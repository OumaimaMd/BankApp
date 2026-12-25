const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { randomUUID } = require('crypto');
const { countCalls, setReady } = require('./monitoring');
const PROTO_PATH = process.env.PROTO_PATH || path.join(__dirname, '../proto');


//Charger le proto
const packageDef = protoLoader.loadSync(
  path.join(__dirname, '../proto/account.proto'),
  { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true }
);
const accountProto = grpc.loadPackageDefinition(packageDef).account;

//Base de données SQLite3
const DB_PATH = process.env.DB_PATH || '/app/data/accounts.db';
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error(err);
  else console.log('SQLite3 connecté');
});

db.run(`CREATE TABLE IF NOT EXISTS accounts (
  id       TEXT PRIMARY KEY,
  owner    TEXT NOT NULL,
  balance  REAL NOT NULL,
  currency TEXT NOT NULL
)`);


function generateId() {
  return 'acc-' + randomUUID();
}

//Implémentation gRPC
const service = {

  CreateAccount: (call, callback) => {
    const { owner, balance, currency } = call.request;
    if (!Number.isFinite(balance) || balance < 0) {
  return callback({ code: grpc.status.INVALID_ARGUMENT, message: 'Le solde initial ne peut pas être négatif' });
}
    const id = generateId();
    db.run(
      `INSERT INTO accounts VALUES (?, ?, ?, ?)`,
      [id, owner, balance, currency],
      (err) => {
        if (err) return callback(err);
        callback(null, { account: { id, owner, balance, currency } });
      }
    );
  },

  GetAccount: (call, callback) => {
    const { id } = call.request;
    db.get(`SELECT * FROM accounts WHERE id = ?`, [id], (err, row) => {
      if (err) return callback(err);
      if (!row) return callback({ code: grpc.status.NOT_FOUND, message: 'Compte introuvable' });
      callback(null, { account: row });
    });
  },

  GetAllAccounts: (call, callback) => {
    db.all(`SELECT * FROM accounts`, [], (err, rows) => {
      if (err) return callback(err);
      callback(null, { accounts: rows });
    });
  },
  UpdateBalance: (call, callback) => {
  const { id, balance } = call.request;
  db.run(
    `UPDATE accounts SET balance = ? WHERE id = ?`,
    [balance, id],
    (err) => {
      if (err) return callback(err);
      db.get(`SELECT * FROM accounts WHERE id = ?`, [id], (err, row) => {
        if (err) return callback(err);
        callback(null, { account: row });
      });
    }
  );
},

};

//Démarrer le serveur gRPC
const server = new grpc.Server();
server.addService(accountProto.AccountService.service, countCalls(service));
server.bindAsync('0.0.0.0:50051', grpc.ServerCredentials.createInsecure(), (err, port) => {
  if (err) { console.error(err); return; }
  console.log(`MS1 Comptes démarré sur le port ${port}`);
  setReady();
});