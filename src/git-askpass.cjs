// Git invokes this helper only for HTTPS authentication. The one-use socket
// is owned by the gatekeeper and is outside the candidate worktree.
const net = require('node:net');
const prompt = process.argv[2] || '';
if (/username/i.test(prompt)) {
  process.stdout.write('x-access-token\n');
} else if (/password/i.test(prompt) && process.env.NIGHTSHIFT_GATE_SOCKET) {
  const socket = net.createConnection(process.env.NIGHTSHIFT_GATE_SOCKET);
  socket.on('data', (data) => process.stdout.write(data));
  socket.on('error', () => { process.exitCode = 1; });
} else {
  process.exitCode = 1;
}
