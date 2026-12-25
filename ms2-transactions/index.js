const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { randomUUID } = require('crypto');
const { Kafka } = require('kafkajs');
const { countCalls, setReady } = require('./monitoring');

const PROTO_PATH = process.env.PROTO_PATH || path.join(__dirname, '../proto');
//Charger les protos 
const packageDef = protoLoader.loadSync(
  path.join(__dirname, '../proto/transaction.proto'),
  { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true }
);
const transactionProto = grpc.loadPackageDefinition(packageDef).transaction;

const accountPackageDef = protoLoader.loadSync(
  path.join(__dirname, '../proto/account.proto'),
  { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true }
);
const accountProto = grpc.loadPackageDefinition(accountPackageDef).account;

//Base de données SQLite3
const DB_PATH = process.env.DB_PATH || '/app/data/transactions.db';
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error(err);
  else console.log('SQLite3 connecté');
});

db.run(`CREATE TABLE IF NOT EXISTS transactions (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  accountId   TEXT NOT NULL,
  amount      REAL NOT NULL,
  toAccountId TEXT,
  newBalance  REAL,
  timestamp   TEXT NOT NULL
)`);

//  Client gRPC vers MS1 
const accountClient = new accountProto.AccountService(
  `${process.env.MS1_HOST || 'localhost'}:50051`,
  grpc.credentials.createInsecure()
);

function grpcCall(client, method, request) {
  return new Promise((resolve, reject) => {
    client[method](request, (err, response) => {
      if (err) reject(err);
      else resolve(response);
    });
  });
}

//  Kafka Producer 
const kafka = new Kafka({ brokers: [process.env.KAFKA_BROKER || 'localhost:9092'] });
const producer = kafka.producer();

async function startKafka() {
  await producer.connect();
  console.log('Kafka producer connecté');
}
startKafka();

function generateId() {
  return 'txn-' + randomUUID();
}
function isValidAmount(amount) {
  return Number.isFinite(amount) && amount > 0;
}

const INVALID_AMOUNT = {
  code: grpc.status.INVALID_ARGUMENT,
  message: 'Le montant doit être supérieur à 0',
};

async function publishTransaction(data) {
  await producer.send({
    topic: 'transaction.done',
    messages: [{ key: data.accountId, value: JSON.stringify(data) }],
  });
  console.log('Kafka publié:', data);
}

//  Implémentation gRPC 
const service = {

  Deposit: async (call, callback) => {
    try {
      const { accountId, amount } = call.request;
      if (!isValidAmount(amount)) return callback(INVALID_AMOUNT);
      // 1. Récupérer le compte depuis MS1
      const accountRes = await grpcCall(accountClient, 'GetAccount', { id: accountId });
      const account = accountRes.account;
      const newBalance = account.balance + amount;

      // 2. Mettre à jour le solde dans MS1
      await grpcCall(accountClient, 'UpdateBalance', { id: accountId, balance: newBalance });

      // 3. Sauvegarder la transaction
      const id = generateId();
      const timestamp = new Date().toISOString();
      db.run(
        `INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, 'deposit', accountId, amount, null, newBalance, timestamp]
      );

      // 4. Publier sur Kafka
      await publishTransaction({ id, type: 'deposit', accountId, amount, newBalance, timestamp });

      callback(null, { newBalance, transactionId: id });
    } catch (err) {
      callback({ code: err.details ? err.code : grpc.status.INTERNAL, message: err.details || err.message });
    }
  },

  Withdraw: async (call, callback) => {
    try {
      const { accountId, amount } = call.request;
      if (!isValidAmount(amount)) return callback(INVALID_AMOUNT);

      const accountRes = await grpcCall(accountClient, 'GetAccount', { id: accountId });
      const account = accountRes.account;

      if (account.balance < amount) {
        return callback({ code: grpc.status.FAILED_PRECONDITION, message: 'Solde insuffisant' });
      }

      const newBalance = account.balance - amount;
      await grpcCall(accountClient, 'UpdateBalance', { id: accountId, balance: newBalance });

      const id = generateId();
      const timestamp = new Date().toISOString();
      db.run(
        `INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, 'withdrawal', accountId, amount, null, newBalance, timestamp]
      );

      await publishTransaction({ id, type: 'withdrawal', accountId, amount, newBalance, timestamp });

      callback(null, { newBalance, transactionId: id });
    } catch (err) {
      callback({ code: err.details ? err.code : grpc.status.INTERNAL, message: err.details || err.message });
    }
  },

  Transfer: async (call, callback) => {
    try {
      const { fromAccountId, toAccountId, amount } = call.request;
      if (!isValidAmount(amount)) return callback(INVALID_AMOUNT);
      
            if (fromAccountId === toAccountId) {
        return callback({ code: grpc.status.INVALID_ARGUMENT, message: 'Les deux comptes doivent être différents' });
      }

      // 1. Lire les deux comptes : si l'un n'existe pas, on s'arrête ici
      const fromRes = await grpcCall(accountClient, 'GetAccount', { id: fromAccountId });
      const toRes = await grpcCall(accountClient, 'GetAccount', { id: toAccountId });
      const fromAccount = fromRes.account;
      const toAccount = toRes.account;

      // 2. Vérifier la devise et le solde
      if (fromAccount.currency !== toAccount.currency) {
        return callback({ code: grpc.status.FAILED_PRECONDITION, message: 'Les deux comptes doivent avoir la même devise' });
      }
      if (fromAccount.balance < amount) {
        return callback({ code: grpc.status.FAILED_PRECONDITION, message: 'Solde insuffisant' });
      }

      // 3. Tout est valide : modifier les deux soldes
      const newFromBalance = fromAccount.balance - amount;
      const newToBalance = toAccount.balance + amount;
      await grpcCall(accountClient, 'UpdateBalance', { id: fromAccountId, balance: newFromBalance });
      await grpcCall(accountClient, 'UpdateBalance', { id: toAccountId, balance: newToBalance });

      const id = generateId();
      const timestamp = new Date().toISOString();
      db.run(
        `INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, 'transfer', fromAccountId, amount, toAccountId, newFromBalance, timestamp]
      );

      await publishTransaction({
        id, type: 'transfer',
        accountId: fromAccountId,
        toAccountId, amount,
        newBalance: newFromBalance,
        timestamp
      });

      callback(null, { newBalance: newFromBalance, transactionId: id });
    } catch (err) {
      callback({ code: err.details ? err.code : grpc.status.INTERNAL, message: err.details || err.message });
    }
  },
};

//  Démarrer le serveur gRPC 
const server = new grpc.Server();
server.addService(transactionProto.TransactionService.service, countCalls(service));
server.bindAsync('0.0.0.0:50052', grpc.ServerCredentials.createInsecure(), (err, port) => {
  if (err) { console.error(err); return; }
  console.log(`MS2 Transactions démarré sur le port ${port}`);
  setReady();
});