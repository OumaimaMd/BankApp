pipeline {
  agent any

  environment {
    SERVICES = 'ms1-comptes ms2-transactions ms3-historique api-gateway'
    TAG      = "${BUILD_NUMBER}"
    TRIVY    = 'aquasec/trivy:0.77.0'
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

  }

  post {
    success { echo "Images construites et validées, version ${TAG}" }
    failure { echo 'Pipeline en échec : voir les logs ci-dessus' }
  }
}
