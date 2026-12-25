const express = require('express');
const { ApolloServer } = require('@apollo/server');
const { expressMiddleware } = require('@as-integrations/express4');
const cors = require('cors');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const path = require('path');
const fs = require('fs');
const client = require('@prometheus-io/client');
const { setReady } = require('./monitoring');

const PROTO_PATH = process.env.PROTO_PATH || path.join(__dirname, '../proto');
const app = express();

//  Middlewares GLOBAUX en tout premier 
//  Compter les requêtes HTTP pour Prometheus
const httpRequests = new client.Counter({
  name: 'http_requests_total',
  help: 'Nombre de requêtes HTTP reçues',
  labelNames: ['method', 'route', 'status'],
});

app.use((req, res, next) => {
  res.on('finish', () => {
    const route = req.route ? req.route.path : req.baseUrl || 'inconnue';
    httpRequests.inc({ method: req.method, route, status: res.statusCode });
  });
  next();
});

app.use(cors());
app.use(express.json());

//  Charger les protos 
const accountProto = grpc.loadPackageDefinition(
  protoLoader.loadSync(path.join(__dirname, '../proto/account.proto'),
  { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true })
).account;

const transactionProto = grpc.loadPackageDefinition(
  protoLoader.loadSync(path.join(__dirname, '../proto/transaction.proto'),
  { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true })
).transaction;

const historyProto = grpc.loadPackageDefinition(
  protoLoader.loadSync(path.join(__dirname, '../proto/history.proto'),
  { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true })
).history;

//  Clients gRPC 
const MS1_HOST = process.env.MS1_HOST || 'localhost';
const MS2_HOST = process.env.MS2_HOST || 'localhost';
const MS3_HOST = process.env.MS3_HOST || 'localhost';

const accountClient = new accountProto.AccountService(
  `${MS1_HOST}:50051`, grpc.credentials.createInsecure()
);
const transactionClient = new transactionProto.TransactionService(
  `${MS2_HOST}:50052`, grpc.credentials.createInsecure()
);
const historyClient = new historyProto.HistoryService(
  `${MS3_HOST}:50053`, grpc.credentials.createInsecure()
);
//  Helper gRPC 
function grpcCall(client, method, request) {
  return new Promise((resolve, reject) => {
    client[method](request, (err, response) => {
      if (err) reject(err);
      else resolve(response);
    });
  });
}

//  Traduire une erreur gRPC en code HTTP
const HTTP_STATUS = {
  [grpc.status.INVALID_ARGUMENT]: 400,
  [grpc.status.NOT_FOUND]: 404,
  [grpc.status.FAILED_PRECONDITION]: 409,
  [grpc.status.UNAVAILABLE]: 503,
};

function sendError(res, err) {
  res.status(HTTP_STATUS[err.code] || 500).json({ error: err.details || err.message });
}

//  Route accueil 
app.get('/', (req, res) => {
  res.json({
    message: 'Bank App API Gateway',
    rest: {
      accounts: 'GET  /accounts',
      account:  'GET  /accounts/:id',
      create:   'POST /accounts',
      deposit:  'POST /transactions/deposit',
      withdraw: 'POST /transactions/withdraw',
      transfer: 'POST /transactions/transfer',
      history:  'GET  /history/:accountId',
    },
    graphql: 'POST /graphql'
  });
});

//  Routes REST Comptes 
app.get('/accounts', async (req, res) => {
  try {
    const result = await grpcCall(accountClient, 'GetAllAccounts', {});
    res.json(result.accounts);
  } catch (err) { sendError(res, err); }
});

app.get('/accounts/:id', async (req, res) => {
  try {
    const result = await grpcCall(accountClient, 'GetAccount', { id: req.params.id });
    res.json(result.account);
  } catch (err) { sendError(res, err); }
});

app.post('/accounts', async (req, res) => {
  try {
    const result = await grpcCall(accountClient, 'CreateAccount', req.body);
    res.status(201).json(result.account);
  } catch (err) { sendError(res, err); }
});

//  Routes REST Transactions 
app.post('/transactions/deposit', async (req, res) => {
  try {
    const result = await grpcCall(transactionClient, 'Deposit', req.body);
    res.json(result);
  } catch (err) { sendError(res, err); }
});

app.post('/transactions/withdraw', async (req, res) => {
  try {
    const result = await grpcCall(transactionClient, 'Withdraw', req.body);
    res.json(result);
  } catch (err) { sendError(res, err); }
});

app.post('/transactions/transfer', async (req, res) => {
  try {
    const result = await grpcCall(transactionClient, 'Transfer', req.body);
    res.json(result);
  } catch (err) { sendError(res, err); }
});

//  Route REST Historique 
app.get('/history/:accountId', async (req, res) => {
  try {
    const result = await grpcCall(historyClient, 'GetHistory', { accountId: req.params.accountId });
    res.json(result.entries);
  } catch (err) { sendError(res, err); }
});

//  GraphQL avec Apollo 
const typeDefs = fs.readFileSync(path.join(__dirname, 'schema.gql'), 'utf8');

const resolvers = {
  Query: {
    account: async (_, { id }) => {
      const res = await grpcCall(accountClient, 'GetAccount', { id });
      return res.account;
    },
    accounts: async () => {
      const res = await grpcCall(accountClient, 'GetAllAccounts', {});
      return res.accounts;
    },
    history: async (_, { accountId }) => {
      const res = await grpcCall(historyClient, 'GetHistory', { accountId });
      return res.entries;
    },
  },
  Mutation: {
    createAccount: async (_, args) => {
      const res = await grpcCall(accountClient, 'CreateAccount', args);
      return res.account;
    },
    deposit: async (_, args) => {
      return await grpcCall(transactionClient, 'Deposit', args);
    },
    withdraw: async (_, args) => {
      return await grpcCall(transactionClient, 'Withdraw', args);
    },
    transfer: async (_, args) => {
      return await grpcCall(transactionClient, 'Transfer', args);
    },
  },
};

//  Démarrer Apollo + Express 
async function main() {
  const server = new ApolloServer({ typeDefs, resolvers });
  await server.start();

  app.use('/graphql', expressMiddleware(server));

  app.listen(3000, () => {
    console.log('API Gateway sur http://localhost:3000');
    console.log('REST    : http://localhost:3000/accounts');
    console.log('GraphQL : http://localhost:3000/graphql');
    setReady();
  });
}

main().catch(console.error);