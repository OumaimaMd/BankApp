# Déploiement sur AWS (EKS)

Ce guide est écrit pour un **Learner Lab AWS Academy**, région `us-east-1`. Les commandes se lancent dans PowerShell, à la racine du dépôt.

> **Coût :** environ 0,25 $ par heure (EKS 0,10 $, deux nœuds `t3.medium`, un Load Balancer, volumes et adresses IP). Estimation à comparer au budget affiché par le lab.
>
> **EKS continue d'être facturé après la fin de la session du lab.** Il faut supprimer le cluster (section 8) avant la fin de chaque séance, en gardant au moins 40 minutes.

## 1. Installer les outils (une seule fois)

```powershell
winget install Amazon.AWSCLI
```

Télécharger `eksctl_Windows_amd64.zip` depuis https://github.com/eksctl-io/eksctl/releases/latest, extraire `eksctl.exe` et l'ajouter au `PATH`. Rouvrir PowerShell, puis vérifier :

```powershell
aws --version
eksctl version
```

## 2. Se connecter (à chaque session du lab)

1. Dans le lab : **Start Lab**, attendre le point vert, puis **AWS Details > AWS CLI > Show**.
2. Copier le bloc affiché dans le fichier `credentials`, à la place de l'ancien contenu :

```powershell
New-Item -ItemType Directory -Force "$HOME\.aws" | Out-Null
notepad "$HOME\.aws\credentials"
```

3. Vérifier :

```powershell
aws configure set region us-east-1
aws sts get-caller-identity
```

Ces identifiants sont secrets et changent à chaque session. Ne jamais les capturer, ni les mettre dans Git.

## 3. Créer les dépôts ECR (une seule fois)

```powershell
$services = "ms1-comptes", "ms2-transactions", "ms3-historique", "api-gateway"
foreach ($s in $services) {
  aws ecr create-repository --repository-name bank-app/$s --query repository.repositoryUri
}
```

## 4. Publier les images avec Jenkins

1. Reconstruire Jenkins, qui contient maintenant AWS CLI : `docker compose -f jenkins/docker-compose.yml up -d --build`
2. **Manage Jenkins > Credentials > System > Global credentials > Add Credentials**
3. **Kind** : *Secret file*, **File** : le fichier `credentials` de la section 2, **ID** : `aws-credentials`

À chaque nouvelle session du lab, ouvrir ce credential, choisir **Update** et renvoyer le nouveau fichier.

Lancer un premier build normal pour que Jenkins découvre le paramètre. Ensuite : **Build with Parameters**, cocher `PUSH_ECR`, puis **Build**. Vérifier :

```powershell
aws ecr list-images --repository-name bank-app/api-gateway
```

## 5. Créer le cluster EKS

La création dure en général 15 à 20 minutes. La facturation du cluster commence ici.

Trouver les rôles du lab :

```powershell
$clusterRole = aws iam list-roles --query "Roles[?contains(RoleName,'LabEksClusterRole')].Arn | [0]" --output text
$nodeRole = aws iam get-role --role-name LabRole --query Role.Arn --output text
if ($clusterRole -eq "None") { $clusterRole = $nodeRole }
$clusterRole
$nodeRole
```

Les deux lignes affichées doivent commencer par `arn:aws:iam::`. Créer ensuite le cluster :

```powershell
$f = "$env:TEMP\bank-app-cluster.yaml"
(Get-Content aws/cluster.yaml -Encoding UTF8) -replace 'CLUSTER_ROLE_ARN', $clusterRole -replace 'NODE_ROLE_ARN', $nodeRole | Set-Content $f -Encoding ASCII
eksctl create cluster -f $f
```

Vérifier : deux nœuds `Ready` et une StorageClass marquée `(default)`.

```powershell
kubectl config current-context
kubectl get nodes
kubectl get storageclass
```

`kubectl` pointe maintenant sur EKS, et non plus sur Docker Desktop. **Toujours vérifier `kubectl config current-context` avant une commande importante.** Pour revenir en local : `kubectl config use-context docker-desktop`.

## 6. Déployer l'application

Dans `helm/bank-app/values-eks.yaml`, remplacer `ACCOUNT_ID` par le numéro de compte (`aws sts get-caller-identity`) et `tag` par le numéro du build publié. Envoyer la modification sur GitHub :

```powershell
git add helm
git commit -m "Valeurs Helm pour EKS"
git push
```

Installer ArgoCD et déclarer l'application :

```powershell
kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl apply -f argocd/application-eks.yaml
kubectl -n argocd get applications
kubectl -n bank-app get pods,pvc,svc
```

Le Load Balancer met quelques minutes à répondre. Récupérer son adresse et tester :

```powershell
$h = kubectl -n bank-app get svc api-gateway -o jsonpath="{.status.loadBalancer.ingress[0].hostname}"
$u = "http://${h}:3000"
Invoke-RestMethod "$u/accounts"
```

Le scénario de test complet est dans le `README.md`, section 8, avec cette valeur de `$u`. L'API est publique et sans authentification : ne pas y mettre de vraies données.

## 7. Installer la supervision

Mêmes commandes que dans le `README.md`, section 7. Elles s'appliquent au cluster EKS, car `kubectl` et `helm` utilisent le contexte actuel.

## 8. Supprimer les ressources

L'ordre est important : le Load Balancer et les volumes EBS sont créés par Kubernetes, et doivent être supprimés **avant** le cluster.

**1. Vérifier le contexte.** Il doit contenir `bank-app` et `us-east-1`. S'il affiche `docker-desktop`, s'arrêter.

```powershell
kubectl config current-context
```

**2. Supprimer l'application et la supervision :**

```powershell
kubectl -n argocd delete application bank-app
kubectl delete namespace bank-app
helm uninstall grafana -n monitoring
helm uninstall prometheus -n monitoring
kubectl delete namespace monitoring
kubectl get pv
```

`kubectl get pv` ne doit plus rien afficher avant de continuer.

**3. Supprimer le cluster :**

```powershell
eksctl delete cluster --name bank-app --region us-east-1 --disable-nodegroup-eviction --wait
```

**4. Vérifier qu'il ne reste rien de payant.** Chaque commande doit afficher `[]` :

```powershell
aws eks list-clusters --query clusters
aws elb describe-load-balancers --query "LoadBalancerDescriptions[].LoadBalancerName"
aws elbv2 describe-load-balancers --query "LoadBalancers[].LoadBalancerName"
aws ec2 describe-volumes --query "Volumes[].VolumeId"
aws ec2 describe-instances --filters "Name=instance-state-name,Values=running" --query "Reservations[].Instances[].InstanceId"
```

Les volumes ou instances d'autres TP peuvent aussi apparaître : ne supprimer que ceux de bank-app.

**5. À la fin du projet seulement**, supprimer aussi les images :

```powershell
foreach ($s in $services) { aws ecr delete-repository --repository-name bank-app/$s --force }
```

## 9. Sécurité et budget

- **Rôles IAM** : le Learner Lab interdit de créer des utilisateurs et des rôles. Le projet utilise donc les rôles fournis (`LabRole`), plus larges que nécessaire. Sur un vrai compte, chaque composant aurait son propre rôle, avec le minimum de droits (ECR seul pour Jenkins, EBS seul pour le pilote de volumes).
- **Budget** : créer une alerte dans **Billing > Budgets** (modèle *Monthly cost budget*). Si le lab refuse l'accès, faire une capture du refus et du budget affiché par le lab.
