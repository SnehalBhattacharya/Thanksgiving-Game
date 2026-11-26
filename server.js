const http = require('http');
const port = process.env.PORT || 3000;

http.createServer((req, res) => {
  res.end('Party game server is working!');
}).listen(port, () => console.log(`Listening on ${port}`));