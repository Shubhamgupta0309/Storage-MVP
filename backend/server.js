const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { createApp } = require("./app");

const PORT = Number(process.env.PORT || 5000);
const { app, storageService } = createApp();

storageService.cleanupExpiredResources().catch((err) => {
  console.error("Startup upload cleanup warning:", err.message);
});

app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
