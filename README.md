# Bank App : déploiement DevOps d'une application microservices

Mini-projet **DevOps**, Dr. Salah Gontara, A.U. 2026-27.
L'application vient du projet **SoA et Microservices** de l'année 2025-26.

Bank App est une application bancaire simplifiée : gestion de comptes, dépôts, retraits, virements et historique des opérations. Ce dépôt contient l'application et tout ce qui sert à la construire, l'analyser, la déployer et la superviser.

| Partie | Outil | État |
|---|---|---|
| Conteneurisation | Docker, Docker Compose | Fait |
| Intégration continue | Jenkins, Trivy | Fait (build et scan) |
| Registre d'images | Amazon ECR | À faire |
| Déploiement | Kubernetes, Helm | Fait en local |
| GitOps | ArgoCD | Fait en local |
| Supervision | Prometheus, Grafana | Fait en local |
| Cloud | Amazon EKS | À faire |

## Sommaire

1. [Architecture](#1-architecture)
2. [Structure du dépôt](#2-structure-du-dépôt)
3. [Prérequis](#3-prérequis)
4. [Lancer en local avec Docker Compose](#4-lancer-en-local-avec-docker-compose)
5. [Intégration continue avec Jenkins](#5-intégration-continue-avec-jenkins)
6. [Déploiement sur Kubernetes](#6-déploiement-sur-kubernetes)
7. [Supervision](#7-supervision)
8. [Tester l'application](#8-tester-lapplication)
9. [Déploiement sur AWS](#9-déploiement-sur-aws)
10. [Suppression des ressources](#10-suppression-des-ressources)
11. [Sécurité](#11-sécurité)
12. [Limites connues](#12-limites-connues)

## 1. Architecture

### Application

```mermaid
flowchart LR
    client[Client] -->|REST / GraphQL| gw[api-gateway :3000]
    gw -->|gRPC| ms1[ms1-comptes :50051]
    gw -->|gRPC| ms2[ms2-transactions :50052]
    gw -->|gRPC| ms3[ms3-historique :50053]
    ms2 -->|gRPC| ms1
    ms2 -->|transaction.done| kafka[(Kafka)]
    kafka -->|transaction.done| ms3
    ms1 --- db1[(SQLite)]
    ms2 --- db2[(SQLite)]
    ms3 --- db3[(RxDB en mémoire)]
```

| Service | Rôle | Données |
|---|---|---|
| `api-gateway` | Point d'entrée REST et GraphQL | aucune |
| `ms1-comptes` | Comptes et soldes | SQLite, volume persistant |
| `ms2-transactions` | Dépôts, retraits, virements ; publie chaque opération dans Kafka | SQLite, volume persistant |
| `ms3-historique` | Historique des opérations, lu depuis Kafka | RxDB en mémoire, reconstruit depuis Kafka au démarrage |
| `kafka` | Messages entre MS2 et MS3 (mode KRaft, sans ZooKeeper) | volume persistant sur Kubernetes |

### Chaîne de déploiement

```mermaid
flowchart LR
    dev[git push] --> gh[GitHub]
    gh --> jenkins[Jenkins : build + scan Trivy]
    jenkins --> img[Images Docker]
    gh --> argo[ArgoCD]
    argo -->|applique le chart Helm| k8s[Kubernetes]
    img --> k8s
    k8s -->|/metrics| prom[Prometheus]
    prom --> graf[Grafana]
```

## 2. Structure du dépôt

```
bank-app/
├── api-gateway/          code et Dockerfile de l'API Gateway
├── ms1-comptes/          code et Dockerfile du service Comptes
├── ms2-transactions/     code et Dockerfile du service Transactions
├── ms3-historique/       code et Dockerfile du service Historique
├── proto/                contrats gRPC partagés
├── docker-compose.yml    exécution en local
├── Jenkinsfile           pipeline : build et scan Trivy
├── jenkins/              image et lancement de Jenkins
├── helm/bank-app/        chart Helm de l'application
├── argocd/               application ArgoCD
├── monitoring/           configuration de Prometheus et Grafana
└── docs/captures/        captures d'écran
```

## 3. Prérequis

- Git
- Docker Desktop, avec Kubernetes activé
- `kubectl` et Helm 4
- PowerShell pour les exemples de la section 8

```powershell
git clone -b devops https://github.com/OumaimaMd/BankApp.git
cd BankApp
```

## 4. Lancer en local avec Docker Compose

```powershell
docker compose up --build -d
docker compose ps
```

L'API répond sur http://localhost:3001.

| Service | Port de l'application | Port de supervision |
|---|---|---|
| `api-gateway` | 3001 | 9104 |
| `ms1-comptes` | 50051 | 9101 |
| `ms2-transactions` | 50052 | 9102 |
| `ms3-historique` | 50053 | 9103 |

```powershell
docker compose logs ms2-transactions   # lire les logs d'un service
docker compose down                    # arrêter, les comptes sont conservés
docker compose down -v                 # arrêter et supprimer les données
```

Avec Compose, Kafka n'a pas de volume : l'historique repart de zéro après `docker compose down`.

### Images Docker

Chaque service a son `Dockerfile` : construction en deux étapes, image `node:24-alpine`, exécution avec l'utilisateur non-root `node`. Les images se construisent depuis la racine du dépôt, car elles ont besoin du dossier `proto/`.

### Variables d'environnement

| Variable | Services | Valeur par défaut | Rôle |
|---|---|---|---|
| `KAFKA_BROKER` | MS2, MS3 | `localhost:9092` | Adresse de Kafka |
| `MS1_HOST` | gateway, MS2 | `localhost` | Adresse de MS1 |
| `MS2_HOST`, `MS3_HOST` | gateway | `localhost` | Adresses de MS2 et MS3 |
| `DB_PATH` | MS1, MS2 | `/app/data/accounts.db`, `/app/data/transactions.db` | Fichier SQLite |
| `MONITORING_PORT` | tous | `9100` | Port de `/health`, `/ready` et `/metrics` |

## 5. Intégration continue avec Jenkins

### Lancer Jenkins

```powershell
docker compose -f jenkins/docker-compose.yml up -d --build
docker exec jenkins-bank cat /var/jenkins_home/secrets/initialAdminPassword
```

Ouvrir http://localhost:8081, saisir ce mot de passe, installer les plugins suggérés, puis créer un compte administrateur.

### Créer le pipeline

1. **New Item**, nom `bank-app`, type **Pipeline**.
2. **Definition** : *Pipeline script from SCM*, **SCM** : *Git*.
3. **Repository URL** : `https://github.com/OumaimaMd/BankApp.git`
4. **Branch Specifier** : `*/devops`
5. **Script Path** : `Jenkinsfile`
6. **Save**, puis **Build Now**.

### Étapes du pipeline

| Étape | Action |
|---|---|
| Build | Construit les 4 images `bank-app/<service>:<numéro du build>` |
| Scan Trivy | Analyse chaque image ; le pipeline échoue dès qu'une vulnérabilité **critique** est trouvée |
| Push ECR | À ajouter avec le déploiement AWS |

![Pipeline Jenkins](docs/captures/jenkins-build.png)

## 6. Déploiement sur Kubernetes

Le chart `helm/bank-app` crée, dans le namespace `bank-app` :

- un `Deployment`, un `Service` et une `ConfigMap` pour chaque microservice ;
- un `StatefulSet` et un `Service` pour Kafka ;
- un volume persistant pour MS1, MS2 et Kafka.

Kubernetes contrôle chaque microservice avec `/health` (liveness) et `/ready` (readiness). MS1 et MS2 ont une seule instance et la stratégie `Recreate`, car deux pods ne doivent pas écrire dans le même fichier SQLite.

Les images doivent exister avec le tag indiqué dans `helm/bank-app/values.yaml` (`image.tag`), qui est le numéro du build Jenkins.

### Avec ArgoCD (méthode utilisée)

Installer ArgoCD, s'il n'est pas déjà présent :

```powershell
kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
```

Déclarer l'application :

```powershell
kubectl apply -f argocd/application.yaml
kubectl -n argocd get applications
kubectl -n bank-app get pods
```

ArgoCD surveille la branche `devops` et applique chaque changement du chart. Il annule aussi les modifications faites à la main dans le cluster.

![Application ArgoCD](docs/captures/argocd.png)

### Avec Helm seul

À utiliser uniquement sans ArgoCD :

```powershell
helm install bank-app ./helm/bank-app -n bank-app --create-namespace
```

### Déployer une nouvelle version

1. Modifier le code, puis `git push`.
2. Lancer le pipeline Jenkins et noter le numéro du build, par exemple `2`.
3. Mettre `tag: "2"` dans `helm/bank-app/values.yaml`, puis `git push`.
4. ArgoCD remplace les pods en quelques minutes.

Pour revenir en arrière, remettre l'ancien numéro et refaire un `git push`.

### Ouvrir l'API

```powershell
kubectl -n bank-app port-forward svc/api-gateway 3002:3000
```

L'API répond sur http://localhost:3002.

![Pods de bank-app](docs/captures/kubernetes-pods.png)

## 7. Supervision

### Installation

Remplacer `MOT-DE-PASSE` par un mot de passe personnel. Il reste dans le cluster, jamais dans Git.

```powershell
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add grafana-community https://grafana-community.github.io/helm-charts
helm repo update
kubectl create namespace monitoring
kubectl -n monitoring create secret generic grafana-auth --from-literal=admin-user=admin --from-literal=admin-password=MOT-DE-PASSE
helm install prometheus prometheus-community/prometheus --version 31.0.2 -n monitoring -f monitoring/prometheus-values.yaml
helm install grafana grafana-community/grafana --version 14.8.0 -n monitoring -f monitoring/grafana-values.yaml --set-file "dashboards.default.bank-app.json=monitoring/bank-app-dashboard.json"
```

### Ouvrir Grafana

```powershell
kubectl -n monitoring port-forward svc/grafana 3003:80
```

Ouvrir http://localhost:3003, se connecter avec `admin`, puis **Dashboards → bank-app**.

### Métriques

Prometheus trouve les pods grâce aux annotations `prometheus.io/*` du chart.

| Source | Métriques |
|---|---|
| Microservices | `grpc_requests_total` (méthode, résultat), mémoire, CPU |
| API Gateway | `http_requests_total` (route, code HTTP), mémoire, CPU |
| Cluster | kube-state-metrics (pods, redémarrages) et node-exporter (CPU et mémoire du nœud) |

Le tableau de bord affiche l'état des services, les appels gRPC, les erreurs, la mémoire, le CPU, les redémarrages et la charge du nœud.

![Tableau de bord Grafana](docs/captures/grafana-dashboard.png)

## 8. Tester l'application

### API REST

| Méthode | Route | Corps |
|---|---|---|
| GET | `/accounts` | |
| GET | `/accounts/:id` | |
| POST | `/accounts` | `owner`, `balance`, `currency` |
| POST | `/transactions/deposit` | `accountId`, `amount` |
| POST | `/transactions/withdraw` | `accountId`, `amount` |
| POST | `/transactions/transfer` | `fromAccountId`, `toAccountId`, `amount` |
| GET | `/history/:accountId` | |

L'API GraphQL est sur `/graphql` ; son schéma est dans `api-gateway/schema.gql`.

### Scénario de test

Utiliser le port 3001 avec Docker Compose, ou 3002 avec Kubernetes.

```powershell
$u = "http://localhost:3002"
$j = "application/json"
$c = Invoke-RestMethod "$u/accounts" -Method Post -ContentType $j -Body '{"owner":"test","balance":100,"currency":"TND"}'
$b = @{ accountId = $c.id; amount = 50 } | ConvertTo-Json
Invoke-RestMethod "$u/transactions/deposit" -Method Post -ContentType $j -Body $b
Start-Sleep 5
Invoke-RestMethod "$u/history/$($c.id)" | Format-Table type, amount, newBalance, timestamp
```

Résultat attendu : `newBalance` vaut 150 et le dépôt apparaît dans l'historique.

### Codes d'erreur

| Code | Cas |
|---|---|
| 400 | Montant nul ou négatif, virement vers le même compte |
| 404 | Compte introuvable |
| 409 | Solde insuffisant, devises différentes |
| 503 | Microservice indisponible |

### Test de résilience

```powershell
kubectl -n bank-app delete pod -l app=ms1-comptes
kubectl -n bank-app get pods
```

Kubernetes recrée le pod et les comptes sont conservés grâce au volume.

![Test de l'application](docs/captures/application-test.png)

## 9. Déploiement sur AWS

> **À compléter.** Cette partie n'est pas encore réalisée. Voici ce qui est prévu.

- **ECR** : un dépôt par microservice et une étape Push dans le `Jenkinsfile`. Les identifiants AWS seront stockés dans Jenkins.
- **EKS** : un petit groupe de nœuds, et le pilote EBS CSI pour les volumes de MS1, MS2 et Kafka.
- **Application** : le même chart Helm, avec l'adresse du registre ECR et `serviceType: LoadBalancer` pour `api-gateway`.
- **Supervision** : les mêmes fichiers `monitoring/`.
- **Coûts** : une alerte AWS Budgets, et la suppression du cluster en dehors des phases de travail.

## 10. Suppression des ressources

### En local

Ces commandes suppriment aussi les données.

```powershell
kubectl -n argocd delete application bank-app
kubectl delete namespace bank-app
helm uninstall grafana -n monitoring
helm uninstall prometheus -n monitoring
kubectl delete namespace monitoring
docker compose down -v
docker compose -f jenkins/docker-compose.yml down
```

L'application ArgoCD doit être supprimée en premier, sinon ArgoCD recrée les ressources.

### Sur AWS

> **À compléter** avec la procédure de suppression du cluster EKS, des Load Balancers, des volumes EBS et des dépôts ECR.

## 11. Sécurité

- Les conteneurs des microservices tournent avec un utilisateur non-root.
- Trivy bloque le pipeline en cas de vulnérabilité critique.
- Aucun mot de passe ni identifiant n'est stocké dans Git.
- Jenkins n'écoute que sur la machine locale (`127.0.0.1`). Il utilise le Docker de la machine, ce qui lui donne des droits étendus : il ne doit pas être exposé sur Internet.

## 12. Limites connues

- Deux opérations simultanées sur le même compte peuvent s'écraser, car MS2 lit puis réécrit le solde sans verrou.
- SQLite impose une seule instance de MS1 et de MS2. Pour en avoir plusieurs, il faudrait une base partagée comme PostgreSQL (Amazon RDS).
- L'API n'a pas d'authentification.
- Kafka n'a qu'un seul broker.

## Auteur

- Nom : Oumaima Mdaini
- Classe : 5émeGL-Groupe1
- GitHub : https://github.com/OumaimaMd
