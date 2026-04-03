console.log("🚀 IoTMesh backend starting...");

const http = require("http");

// keep server alive (REQUIRED by Render)
http.createServer((req, res) => {
  res.writeHead(200);
  res.end("OK");
}).listen(process.env.PORT || 3000, () => {
  console.log("🌐 Server running on port", process.env.PORT || 3000);
});

// keep process alive
setInterval(() => {
  console.log("⏳ Alive ping...");
}, 10000);
