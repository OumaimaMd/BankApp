pipeline {
  agent any

  environment {
    SERVICES   = 'ms1-comptes ms2-transactions ms3-historique api-gateway'
    TAG        = "${BUILD_NUMBER}"
    TRIVY      = 'aquasec/trivy:0.77.0'
    AWS_REGION = 'us-east-1'
  }

  parameters {
    booleanParam(name: 'PUSH_ECR', defaultValue: false, description: 'Publier les images sur Amazon ECR')
  }

  options {
    timeout(time: 30, unit: 'MINUTES')
    disableConcurrentBuilds()
  }

  stages {

    // Construire une image par microservice
    stage('Build') {
      steps {
        sh '''
          for s in $SERVICES; do
            echo "=== Build de $s ==="
            docker build -f $s/Dockerfile -t bank-app/$s:$TAG .
          done
        '''
      }
    }

    // Chercher les vulnérabilités : une seule CRITICAL fait échouer le pipeline
    stage('Scan Trivy') {
      steps {
        sh '''
          for s in $SERVICES; do
            echo "=== Scan de $s ==="
            docker run --rm \
              -v /var/run/docker.sock:/var/run/docker.sock \
              -v trivy-cache:/root/.cache/trivy \
              $TRIVY image --scanners vuln --severity CRITICAL --exit-code 1 --no-progress --table-mode detailed \
              bank-app/$s:$TAG
          done
        '''
      }
    }

    // Publier les images, seulement si le build et le scan ont réussi
    stage('Push ECR') {
      when { expression { params.PUSH_ECR } }
      steps {
        // Fichier d'identifiants AWS gardé dans Jenkins, jamais dans Git
        withCredentials([file(credentialsId: 'aws-credentials', variable: 'AWS_SHARED_CREDENTIALS_FILE')]) {
          sh '''
            # Connexion ECR dans un dossier temporaire, effacé à la fin
            export DOCKER_CONFIG=$(mktemp -d)
            trap 'rm -rf "$DOCKER_CONFIG"' EXIT

            ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
            REGISTRY="$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com"
            aws ecr get-login-password --region $AWS_REGION | docker login --username AWS --password-stdin $REGISTRY

            for s in $SERVICES; do
              echo "=== Push de $s ==="
              docker tag bank-app/$s:$TAG $REGISTRY/bank-app/$s:$TAG
              docker push $REGISTRY/bank-app/$s:$TAG
            done
          '''
        }
      }
    }

  }

  post {
    success { echo "Images construites et validées, version ${TAG}" }
    failure { echo 'Pipeline en échec : voir les logs ci-dessus' }
  }
}
