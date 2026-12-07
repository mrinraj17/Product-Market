
const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();

app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PI_API = "https://api.minepi.com/v2";
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS listings (
      id BIGSERIAL PRIMARY KEY,
      seller_id BIGINT REFERENCES sellers(id),
      listing_type TEXT NOT NULL
        CHECK (listing_type IN ('product', 'service')),
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      price_pi NUMERIC(20,8) NOT NULL
        CHECK (price_pi > 0),
      image_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

app.get("/", (req, res) => {
  res.send("Product Market Backend is running");
});

app.get("/health", (req, res) => {
  res.json({ status: "OK" });
});

// Pi Login verification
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

// Seller Registration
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
      [user.username, sellerName.trim(), contact.trim()]
    );

    res.status(201).json({
      message: "Seller registered successfully",
      seller: result.rows[0]
    });

  } catch (error) {
    console.error("Seller error:", error.message);
    res.status(500).json({
      error: "Seller registration failed"
    });
  }
});

// Add Product or Service
app.post("/api/listings", async (req, res) => {
  try {
    const {
      accessToken,
      listingType,
      name,
      description,
      category,
      pricePi,
      imageUrl
    } = req.body;

    if (
      !accessToken ||
      !["product", "service"].includes(listingType) ||
      !name?.trim() ||
      !description?.trim() ||
      !category?.trim() ||
      !Number.isFinite(Number(pricePi)) ||
      Number(pricePi) <= 0
    ) {
      return res.status(400).json({
        error: "Please provide all required listing details."
      });
    }

    const user = await verifyPiUser(accessToken);

    const seller = await pool.query(
      "SELECT id FROM sellers WHERE pi_username = $1",
      [user.username]
    );

    if (seller.rows.length === 0) {
      return res.status(403).json({
        error: "Please register as a seller first."
      });
    }

    const result = await pool.query(
      `INSERT INTO listings
       (seller_id, listing_type, name, description,
        category, price_pi, image_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        seller.rows[0].id,
        listingType,
        name.trim(),
        description.trim(),
        category.trim(),
        Number(pricePi),
        imageUrl || null
      ]
    );

    res.status(201).json({
      message: "Listing added successfully",
      listing: result.rows[0]
    });

  } catch (error) {
    console.error("Listing error:", error.message);
    res.status(500).json({
      error: "Could not add listing."
    });
  }
});

// View Products and Services
app.get("/api/listings", async (req, res) => {
  try {
    const { type } = req.query;

    if (type && !["product", "service"].includes(type)) {
      return res.status(400).json({
        error: "Invalid listing type."
      });
    }

    let result;

    if (type) {
      result = await pool.query(
        `SELECT l.id, l.listing_type, l.name,
                l.description, l.category, l.price_pi,
                l.image_url, l.created_at, s.seller_name
         FROM listings l
         JOIN sellers s ON l.seller_id = s.id
         WHERE l.listing_type = $1
         ORDER BY l.created_at DESC`,
        [type]
      );
    } else {
      result = await pool.query(
        `SELECT l.id, l.listing_type, l.name,
                l.description, l.category, l.price_pi,
                l.image_url, l.created_at, s.seller_name
         FROM listings l
         JOIN sellers s ON l.seller_id = s.id
         ORDER BY l.created_at DESC`
      );
    }

    res.json({ listings: result.rows });

  } catch (error) {
    console.error("Fetch listings error:", error.message);
    res.status(500).json({
      error: "Could not load listings."
    });
  }
});

// Pi Payment: Server-side Approval
app.post("/api/payments/approve", async (req, res) => {
  try {
    const { paymentId } = req.body;

    if (!paymentId || !process.env.PI_API_KEY) {
      return res.status(400).json({
        error: "Payment ID or API key missing."
      });
    }

    const response = await fetch(
      `${PI_API}/payments/${encodeURIComponent(paymentId)}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Key ${process.env.PI_API_KEY}`
        }
      }
    );

    const result = await response.json();

    return res.status(response.status).json(result);

  } catch (error) {
    console.error("Payment approval error:", error.message);
    return res.status(500).json({
      error: "Payment approval failed."
    });
  }
});

// Pi Payment: Server-side Completion
app.post("/api/payments/complete", async (req, res) => {
  try {
    const { paymentId, txid } = req.body;

    if (!paymentId || !txid || !process.env.PI_API_KEY) {
      return res.status(400).json({
        error: "Payment ID, transaction ID or API key missing."
      });
    }

    const response = await fetch(
      `${PI_API}/payments/${encodeURIComponent(paymentId)}/complete`,
      {
        method: "POST",
        headers: {
          Authorization: `Key ${process.env.PI_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ txid })
      }
    );

    const result = await response.json();

    return res.status(response.status).json(result);

  } catch (error) {
    console.error("Payment completion error:", error.message);
    return res.status(500).json({
      error: "Payment completion failed."
    });
  }
});

// Start server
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
