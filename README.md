# Bank App : déploiement DevOps d'une application microservices

Mini-projet **DevOps**, Dr. Salah Gontara, A.U. 2026-27.
L'application vient du projet **SoA et Microservices** de l'année 2025-26.

Bank App est une application bancaire simplifiée : gestion de comptes, dépôts, retraits, virements et historique des opérations. Ce dépôt contient l'application et tout ce qui sert à la construire, l'analyser, la déployer et la superviser.

| Partie | Outil | État |
|---|---|---|
| Conteneurisation | Docker, Docker Compose | Fait |
| Intégration continue | Jenkins, Trivy | Fait (build, scan, publication) |
| Registre d'images | Amazon ECR | Fait |
| Déploiement | Kubernetes, Helm | Fait en local et sur EKS |
| GitOps | ArgoCD | Fait en local et sur EKS |
| Supervision | Prometheus, Grafana | Fait en local et sur EKS |
| Cloud | Amazon EKS | Fait le 28/12/2026, puis cluster supprimé pour limiter les coûts |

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
    jenkins --> img[Images : Docker local ou Amazon ECR]
    gh --> argo[ArgoCD]
    argo -->|applique le chart Helm| k8s[Kubernetes : Docker Desktop ou Amazon EKS]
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
├── Jenkinsfile           pipeline : build, scan Trivy, publication sur ECR
├── jenkins/              image et lancement de Jenkins
├── helm/bank-app/        chart Helm de l'application
├── argocd/               applications ArgoCD (locale et EKS)
├── aws/                  configuration du cluster EKS
├── monitoring/           configuration de Prometheus et Grafana
├── docs/aws.md           guide complet du déploiement AWS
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
| Push ECR | Publie les images sur Amazon ECR, seulement si la case `PUSH_ECR` est cochée |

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

L'application a été déployée sur Amazon EKS le 28 décembre 2026, dans un Learner Lab AWS Academy. Les commandes complètes sont dans [docs/aws.md](docs/aws.md).

| Élément | Choix |
|---|---|
| Région | `us-east-1` |
| Cluster | EKS, Kubernetes 1.36, créé avec `eksctl` et `aws/cluster.yaml` |
| Nœuds | 2 instances `t3.medium` |
| Images | 4 dépôts ECR `bank-app/<service>`, remplis par Jenkins |
| Stockage | Volumes EBS créés par le pilote EBS CSI |
| Accès | Load Balancer AWS devant `api-gateway`, port 3000 |
| Déploiement | ArgoCD, avec le même chart Helm et `values-eks.yaml` |

### Architecture AWS

```mermaid
flowchart LR
    user[Utilisateur] -->|HTTP :3000| lb[Load Balancer AWS]
    jenkins[Jenkins en local] -->|push des images| ecr[Amazon ECR]
    github[GitHub, branche devops] --> argo
    subgraph aws[AWS us-east-1]
        ecr
        ebs[(Volumes EBS)]
        budget[AWS Budgets : alerte à 20 $]
        subgraph vpc[VPC]
            lb
            subgraph eks[Cluster EKS bank-app, 2 nœuds t3.medium]
                argo[ArgoCD]
                gw[api-gateway]
                ms[ms1-comptes, ms2-transactions, ms3-historique]
                kafka[Kafka]
                mon[Prometheus et Grafana]
            end
        end
    end
    lb --> gw
    gw -->|gRPC| ms
    ms <--> kafka
    argo -->|déploie| gw
    ecr -->|images| eks
    ms --- ebs
    kafka --- ebs
    mon -->|/metrics| ms
```

### Étapes

1. Créer les dépôts ECR, puis publier les images avec Jenkins (`PUSH_ECR`).
2. Mettre le numéro du build dans `helm/bank-app/values-eks.yaml`, puis `git push`.
3. Créer le cluster EKS avec `eksctl` (35 minutes environ).
4. Installer ArgoCD et appliquer `argocd/application-eks.yaml`.
5. Installer Prometheus et Grafana avec les fichiers de `monitoring/`.

### Images sur ECR

![Création des dépôts ECR](docs/captures/ecr-depots.png)

### Cluster et ressources

![Cluster EKS](docs/captures/eks-cluster.png)

![Ressources du cluster](docs/captures/eks-ressources.png)

![Nœuds du cluster](docs/captures/eks-noeuds.png)

![Instances, Load Balancer et volumes](docs/captures/ec2-resume.png)

![Load Balancer](docs/captures/load-balancer.png)

### Application accessible sur Internet

Un compte a été créé avec un solde de 100, puis 60 dépôts de 1 ont été envoyés par le Load Balancer : le solde final est 160.

![ArgoCD, pods, volumes et services sur EKS](docs/captures/eks-application.png)

![Application sur AWS](docs/captures/application-aws.png)

### Supervision sur EKS

![Grafana sur EKS](docs/captures/grafana-eks.png)

### Coûts

- Le cluster coûte environ 0,25 $ par heure (estimation).
- Une alerte AWS Budgets de 20 $ par mois est en place.
- Le cluster est supprimé en dehors des phases de travail et de démonstration.

![Budget AWS](docs/captures/budget.png)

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

Le Load Balancer et les volumes EBS sont créés par Kubernetes : il faut les supprimer **avant** le cluster. Vérifier d'abord que `kubectl` pointe sur EKS (le résultat doit contenir `bank-app` et `us-east-1`, et non `docker-desktop`).

```powershell
kubectl config current-context
kubectl -n argocd delete application bank-app
kubectl delete namespace bank-app
helm uninstall grafana -n monitoring
helm uninstall prometheus -n monitoring
kubectl delete namespace monitoring
kubectl get pv
```

Quand `kubectl get pv` affiche `No resources found`, supprimer le cluster :

```powershell
eksctl delete cluster --name bank-app --region us-east-1 --disable-nodegroup-eviction --wait
```

Vérifier ensuite qu'il ne reste rien de payant. Chaque commande doit afficher `[]` :

```powershell
aws eks list-clusters --query clusters
aws elb describe-load-balancers --query "LoadBalancerDescriptions[].LoadBalancerName"
aws elbv2 describe-load-balancers --query "LoadBalancers[].LoadBalancerName"
aws ec2 describe-volumes --query "Volumes[].VolumeId"
aws ec2 describe-instances --filters "Name=instance-state-name,Values=running" --query "Reservations[].Instances[].InstanceId"
```

Cette procédure a été suivie le 28 décembre 2026 : les cinq résultats étaient vides. Les dépôts ECR sont gardés jusqu'à la fin du projet ; leur suppression est décrite dans [docs/aws.md](docs/aws.md).

![Suppression de l'application](docs/captures/suppression-1.png)

![Suppression du cluster](docs/captures/suppression-2.png)

## 11. Sécurité

- Les conteneurs des microservices tournent avec un utilisateur non-root.
- Trivy bloque le pipeline en cas de vulnérabilité critique.
- Aucun mot de passe ni identifiant n'est stocké dans Git. Les identifiants AWS sont gardés dans Jenkins et changent à chaque session du lab.
- Le Learner Lab interdit de créer des rôles IAM : le projet utilise les rôles fournis, plus larges que nécessaire.
- Jenkins n'écoute que sur la machine locale (`127.0.0.1`). Il utilise le Docker de la machine, ce qui lui donne des droits étendus : il ne doit pas être exposé sur Internet.

## 12. Limites connues

- Deux opérations simultanées sur le même compte peuvent s'écraser, car MS2 lit puis réécrit le solde sans verrou.
- SQLite impose une seule instance de MS1 et de MS2. Pour en avoir plusieurs, il faudrait une base partagée comme PostgreSQL (Amazon RDS).
- L'API n'a pas d'authentification et utilise HTTP, y compris derrière le Load Balancer AWS.
- Kafka n'a qu'un seul broker.

## Auteur

- Nom : Oumaima Mdaini
- Classe : 5émeGL-Groupe1
- GitHub : https://github.com/OumaimaMd
