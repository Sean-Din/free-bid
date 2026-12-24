// One copy of the relay code serves several people, each in a process of their own:
//   node server.js mauro      -> private files in data/mauro/
// data/<name>/: port.txt, token.txt, freelancer-token.txt, dashboard.json, search-settings.json, relay.log
const fs = require('fs');
const path = require('path');

const name = process.argv[2] || process.env.RELAY_NAME || '';
const root = process.env.RELAY_DATA || path.join(__dirname, 'data');
if (!/^[a-z0-9_-]+$/.test(name) || !fs.existsSync(path.join(root, name))) {
  console.error('Whose relay? Usage: node server.js <name>, with an existing folder ' + path.join(root, '<name>') + '\nTo add a person: sudo bash setup.sh <name> <port>');
  process.exit(1);
}
const file = (f) => path.join(root, name, f);
let port = Number(process.env.PORT);
if (!port) { try { port = Number(fs.readFileSync(file('port.txt'), 'utf8')); } catch (_) {} }
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('No valid port in ' + file('port.txt'));   // no default: two people must never share one
  process.exit(1);
}
module.exports = { name, port, file };
