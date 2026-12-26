# Alternative: parse, change and write back, which also changes the layout.
node -e '
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync("config/sensors.json", "utf8"));
config.sensors.find((s) => s.name === "greenhouse").interval_seconds = 300;
fs.writeFileSync("config/sensors.json", JSON.stringify(config, null, 2));
'
