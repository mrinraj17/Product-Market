
const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());

const PI_API = "https://api.minepi.com/v2";
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.send("Product Market Backend is running");
});

app.get("/health", (req, res) => {
  res.json({ status: "OK" });
});

// Verify Pi user authentication
app.post("/api/auth/verify", async (req, res) => {
  try {
    const { accessToken } = req.body;

    if (!accessToken) {
      return res.status(400).json({
        error: "Access token required"
      });
    }

    const response = await fetch(`${PI_API}/me`, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });

    const data = await response.json();

    return res.status(response.status).json(data);

  } catch (error) {
    return res.status(500).json({
      error: "Authentication verification failed"
    });
  }
});

app.listen(PORT, () => {
  console.log(`Product Market running on port ${PORT}`);
});
