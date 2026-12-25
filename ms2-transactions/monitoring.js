const http = require('http');
const client = require('@prometheus-io/client');

const PORT = process.env.MONITORING_PORT || 9100;

//Métriques standard de Node.js : mémoire, CPU, event loop...
client.collectDefaultMetrics();

//Métrique applicative : nombre d'appels gRPC reçus, par méthode et résultat
const grpcRequests = new client.Counter({
  name: 'grpc_requests_total',
  help: 'Nombre d\'appels gRPC reçus',
  labelNames: ['method', 'status'],
});

//Entoure chaque méthode gRPC pour compter ses appels
function countCalls(service) {
  const counted = {};
  for (const [method, fn] of Object.entries(service)) {
    counted[method] = (call, callback) => fn(call, (err, response) => {
      grpcRequests.inc({ method, status: err ? 'error' : 'ok' });
      callback(err, response);
    });
  }
  return counted;
}

let ready = false;
function setReady() { ready = true; }

//Petit serveur HTTP, à côté du serveur gRPC
http.createServer(async (req, res) => {
  if (req.url === '/health') {          //le processus tourne (liveness)
    res.end('OK');
  } else if (req.url === '/ready') {    //le service accepte des appels (readiness)
    res.statusCode = ready ? 200 : 503;
    res.end(ready ? 'READY' : 'NOT READY');
  } else if (req.url === '/metrics') {
    res.setHeader('Content-Type', client.register.contentType);
    res.end(await client.register.metrics());
  } else {
    res.statusCode = 404;
    res.end();
  }
}).listen(PORT, () => console.log(`Monitoring sur le port ${PORT}`));

module.exports = { countCalls, setReady };
