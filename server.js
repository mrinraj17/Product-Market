
const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();

app.use(cors());
app.use(express.json());

const PI_API = "https://api.minepi.com/v2";
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

// Create Seller Database Table
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sellers (
      id BIGSERIAL PRIMARY KEY,
      pi_username TEXT UNIQUE NOT NULL,
      seller_name TEXT NOT NULL,
      contact TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

// Verify Pi user
async function verifyPiUser(accessToken) {
  const response = await fetch(`${PI_API}/me`, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  if (!response.ok) {
    throw new Error("Invalid Pi access token");
  }

  return await response.json();
}

app.get("/", (req, res) => {
  res.send("Product Market Backend is running");
});

app.get("/health", (req, res) => {
  res.json({ status: "OK" });
});

// Verify Pi authentication
app.post("/api/auth/verify", async (req, res) => {
  try {
    const { accessToken } = req.body;

    if (!accessToken) {
      return res.status(400).json({
        error: "Access token required"
      });
    }

    const user = await verifyPiUser(accessToken);

    return res.json(user);

  } catch (error) {
    return res.status(401).json({
      error: "Authentication verification failed"
    });
  }
});

// Register Seller
app.post("/api/sellers", async (req, res) => {
  try {
    const { accessToken, sellerName, contact } = req.body;

    if (!accessToken || !sellerName || !contact) {
      return res.status(400).json({
        error: "All fields are required"
      });
    }

    const user = await verifyPiUser(accessToken);

    const result = await pool.query(
      `INSERT INTO sellers
       (pi_username, seller_name, contact)
       VALUES ($1, $2, $3)
       ON CONFLICT (pi_username)
       DO UPDATE SET
         seller_name = EXCLUDED.seller_name,
         contact = EXCLUDED.contact
       RETURNING id, pi_username, seller_name, created_at`,
      [
        user.username,
        sellerName.trim(),
        contact.trim()
      ]
    );

    return res.status(201).json({
      message: "Seller registered successfully",
      seller: result.rows[0]
    });

  } catch (error) {
    console.error("Seller registration error:", error.message);

    return res.status(500).json({
      error: "Seller registration failed"
    });
  }
});

// Start server after database is ready
initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Product Market running on port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error("Database initialization failed:", error.message);
    process.exit(1);
  });
