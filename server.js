const crypto = require("crypto");
console.log("Node.js version:", process.version);
const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const PiNetwork = require("pi-backend").default;

const pi = new PiNetwork(
  process.env.PI_API_KEY,
  process.env.PI_WALLET_SEED
);console.log("A2U SDK check:", typeof pi.createPayment);
console.log("A2U methods:", {
  createPayment: typeof pi.createPayment,
  submitPayment: typeof pi.submitPayment,
  completePayment: typeof pi.completePayment,
  getIncompleteServerPayments: typeof pi.getIncompleteServerPayments
});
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

// Pi Server API request
async function piRequest(path, options = {}) {
  if (!process.env.PI_API_KEY) {
    throw new Error("Pi API key is not configured");
  }

  const response = await fetch(`${PI_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Key ${process.env.PI_API_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const data = await response.json().catch(() => ({}));

  return { response, data };
}

// Verify payment belongs to this order and buyer
function verifyPaymentDetails(payment, order, paymentId) {
  const correctAmount =
    Math.abs(Number(payment.amount) - Number(order.amount)) < 0.00000001;

  const correctBuyer =
    payment.user_uid === order.buyer_uid;

  const correctOrder =
    String(payment.metadata?.orderId) === String(order.id);

  const correctId =
    payment.identifier === paymentId;

  if (!correctAmount || !correctBuyer ||
      !correctOrder || !correctId) {
    throw new Error("Payment details do not match this order");
  }

  if (payment.status?.cancelled ||
      payment.status?.user_cancelled) {
    throw new Error("Payment was cancelled");
  }
}

// Initialize database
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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY,
      listing_id BIGINT NOT NULL REFERENCES listings(id),
      buyer_uid TEXT NOT NULL,
      amount NUMERIC(20,8) NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'paid')),
      payment_id TEXT UNIQUE,
      txid TEXT UNIQUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      paid_at TIMESTAMPTZ
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS a2u_test_recipients (
      uid TEXT PRIMARY KEY,
      consented_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}


// Health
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

// Register Testnet A2U recipient with explicit consent
app.post("/api/a2u/register-recipient", async (req, res) => {
  try {
    const { accessToken, consent } = req.body;

    if (!accessToken || consent !== true) {
      return res.status(400).json({
        error: "Login and explicit consent are required."
      });
    }

    const user = await verifyPiUser(accessToken);

    if (!user.uid) {
      return res.status(401).json({
        error: "Could not verify Pi user UID."
      });
    }

    await pool.query(
      `INSERT INTO a2u_test_recipients (uid)
       VALUES ($1)
       ON CONFLICT (uid)
       DO UPDATE SET consented_at = NOW()`,
      [user.uid]
    );

    return res.status(201).json({
      message: "Testnet A2U recipient registered",
      status: "registered"
    });

  } catch (error) {
    console.error("A2U recipient registration error:", error.message);

    return res.status(500).json({
      error: "Recipient registration failed."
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

// Create Order using actual database price
app.post("/api/orders", async (req, res) => {
  try {
    const { accessToken, listingId } = req.body;

    if (!accessToken || !listingId ||
        !/^\d+$/.test(String(listingId))) {
      return res.status(400).json({
        error: "Valid login and listing ID required."
      });
    }

    const user = await verifyPiUser(accessToken);

    const listing = await pool.query(
      `SELECT id, listing_type, name, price_pi
       FROM listings
       WHERE id = $1`,
      [listingId]
    );

    if (listing.rows.length === 0) {
      return res.status(404).json({
        error: "Listing not found."
      });
    }

    const item = listing.rows[0];

    const order = await pool.query(
      `INSERT INTO orders
       (listing_id, buyer_uid, amount)
       VALUES ($1, $2, $3)
       RETURNING id, listing_id, buyer_uid, amount, status`,
      [item.id, user.uid, item.price_pi]
    );

    res.status(201).json({
      message: "Order created",
      order: order.rows[0],
      item: {
        name: item.name,
        type: item.listing_type
      }
    });

  } catch (error) {
    console.error("Order error:", error.message);
    res.status(500).json({
      error: "Could not create order."
    });
  }
});

// Get Pi payment information
async function getPiPayment(paymentId) {
  const { response, data } = await piRequest(
    `/payments/${encodeURIComponent(paymentId)}`
  );

  if (!response.ok) {
    throw new Error("Could not verify Pi payment");
  }

  return data;
}

// Approve Pi Payment
app.post("/api/payments/approve", async (req, res) => {
  try {
    const { paymentId, orderId, accessToken } = req.body;

    if (!paymentId || !orderId || !accessToken) {
      return res.status(400).json({
        error: "Payment ID, order ID and login required."
      });
    }

    const user = await verifyPiUser(accessToken);

    const result = await pool.query(
      "SELECT * FROM orders WHERE id = $1",
      [orderId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "Order not found."
      });
    }

    const order = result.rows[0];

    if (order.buyer_uid !== user.uid) {
      return res.status(403).json({
        error: "This order does not belong to you."
      });
    }

    if (order.status === "paid") {
      return res.json({
        message: "Order already paid."
      });
    }

    if (order.status === "approved" &&
        order.payment_id !== paymentId) {
      return res.status(409).json({
        error: "Another payment is already linked to this order."
      });
    }

    if (order.payment_id &&
        order.payment_id !== paymentId) {
      return res.status(409).json({
        error: "Payment ID does not match this order."
      });
    }

    const payment = await getPiPayment(paymentId);

    verifyPaymentDetails(payment, order, paymentId);

    if (!payment.status?.developer_approved) {
      const approval = await piRequest(
        `/payments/${encodeURIComponent(paymentId)}/approve`,
        { method: "POST" }
      );

      if (!approval.response.ok) {
        return res.status(502).json({
          error: "Pi payment approval failed."
        });
      }

      if (!approval.data.status?.developer_approved) {
        return res.status(502).json({
          error: "Pi approval could not be confirmed."
        });
      }
    }

    await pool.query(
      `UPDATE orders
       SET status = 'approved', payment_id = $1
       WHERE id = $2 AND buyer_uid = $3`,
      [paymentId, orderId, user.uid]
    );

    res.json({
      message: "Payment approved successfully."
    });

  } catch (error) {
    console.error("Payment approval error:", error.message);
    res.status(500).json({
      error: error.message || "Payment approval failed."
    });
  }
});

// Complete Pi Payment
app.post("/api/payments/complete", async (req, res) => {
  try {
    const { paymentId, orderId, txid, accessToken } = req.body;

    if (!paymentId || !orderId || !txid || !accessToken) {
      return res.status(400).json({
        error: "Payment ID, order ID, transaction ID and login required."
      });
    }

    const user = await verifyPiUser(accessToken);

    const result = await pool.query(
      "SELECT * FROM orders WHERE id = $1",
      [orderId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "Order not found."
      });
    }

    const order = result.rows[0];

    if (order.buyer_uid !== user.uid ||
        order.payment_id !== paymentId) {
      return res.status(403).json({
        error: "Order or payment ownership mismatch."
      });
    }

    if (order.status === "paid") {
      return res.json({
        message: "Order already paid.",
        status: "paid"
      });
    }

    if (order.status !== "approved") {
      return res.status(409).json({
        error: "Payment has not been approved."
      });
    }

    const payment = await getPiPayment(paymentId);

    verifyPaymentDetails(payment, order, paymentId);

    if (!payment.transaction ||
        payment.transaction.txid !== txid ||
        payment.transaction.verified !== true) {
      return res.status(400).json({
        error: "Blockchain transaction is not verified."
      });
    }

    const completion = await piRequest(
      `/payments/${encodeURIComponent(paymentId)}/complete`,
      {
        method: "POST",
        body: JSON.stringify({ txid })
      }
    );

    if (!completion.response.ok) {
      return res.status(502).json({
        error: "Pi payment completion failed."
      });
    }

    const completedPayment = completion.data;

    if (
      completedPayment.status?.developer_completed !== true ||
      completedPayment.status?.transaction_verified !== true ||
      completedPayment.transaction?.verified !== true ||
      completedPayment.transaction?.txid !== txid
    ) {
      return res.status(502).json({
        error: "Payment completion could not be verified."
      });
    }

    await pool.query(
      `UPDATE orders
       SET status = 'paid',
           txid = $1,
           paid_at = NOW()
       WHERE id = $2
         AND buyer_uid = $3
         AND payment_id = $4
         AND status = 'approved'`,
      [txid, orderId, user.uid, paymentId]
    );

    const finalOrder = await pool.query(
      "SELECT id, listing_id, amount, status, paid_at FROM orders WHERE id = $1",
      [orderId]
    );

    if (finalOrder.rows[0].status !== "paid") {
      return res.status(409).json({
        error: "Order status could not be updated."
      });
    }

    res.json({
      message: "Pi payment completed successfully.",
      order: finalOrder.rows[0]
    });

  } catch (error) {
    console.error("Payment completion error:", error.message);
    res.status(500).json({
      error: error.message || "Payment completion failed."
    });
  }
});
// Check incomplete A2U payments (Read Only)
app.get("/api/a2u/status", async (req, res) => {
  try {
    const suppliedSecret = req.get("x-admin-secret") || "";
    const expectedSecret = process.env.A2U_ADMIN_SECRET || "";

    if (
      !expectedSecret ||
      Buffer.byteLength(suppliedSecret) !== Buffer.byteLength(expectedSecret) ||
      !crypto.timingSafeEqual(
        Buffer.from(suppliedSecret),
        Buffer.from(expectedSecret)
      )
    ) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    const result = await pi.getIncompleteServerPayments();
const payments = result?.incomplete_server_payments;

return res.json({
  incompleteCount: Array.isArray(payments) ? payments.length : null,
  status: "read_only"
});

  

  } catch (error) {
    console.error("A2U status error:", error.message);
    return res.status(500).json({
      error: "Could not check A2U status"
    });
  }
});
// A2U Testnet Payment
app.post("/api/a2u/test-payment", async (req, res) => {
  let client;
  let paymentId;

  try {
    const suppliedSecret = req.get("x-admin-secret") || "";
    const expectedSecret = process.env.A2U_ADMIN_SECRET || "";

    if (!expectedSecret ||
        Buffer.byteLength(suppliedSecret) !== Buffer.byteLength(expectedSecret) ||
        !crypto.timingSafeEqual(
          Buffer.from(suppliedSecret),
          Buffer.from(expectedSecret)
        )) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    const { uid } = req.body;

    if (typeof uid !== "string" || !uid.trim()) {
      return res.status(400).json({ error: "Valid Testnet UID required" });
    }

    if (!pi.createPayment || !pi.submitPayment ||
        !pi.completePayment || !pi.getIncompleteServerPayments) {
      return res.status(500).json({
        error: "Required Pi SDK methods are unavailable"
      });
    }

    client = await pool.connect();

    // Prevent simultaneous A2U payments
    await client.query("SELECT pg_advisory_lock(824617)");

    await client.query(`
      CREATE TABLE IF NOT EXISTS a2u_test_payments (
        id BIGSERIAL PRIMARY KEY,
        uid TEXT UNIQUE NOT NULL,
        amount NUMERIC(20,8) NOT NULL,
        payment_id TEXT UNIQUE,
        txid TEXT UNIQUE,
        status TEXT NOT NULL DEFAULT 'processing',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    const previous = await client.query(
      "SELECT status FROM a2u_test_payments WHERE uid = $1",
      [uid.trim()]
    );

    if (previous.rows.length) {
      return res.status(409).json({
        error: "This UID has already been used",
        status: previous.rows[0].status
      });
    }

const recipient = await client.query(
  "SELECT uid FROM a2u_test_recipients WHERE uid = $1",
  [uid.trim()]
);

if (recipient.rows.length === 0) {
  return res.status(403).json({
    error: "This UID has not registered and consented to receive A2U."
  });
}

    const incomplete = await pi.getIncompleteServerPayments();
const incompletePayments = incomplete?.incomplete_server_payments;

if (!Array.isArray(incompletePayments)) {
  throw new Error("Unexpected incomplete payment response");
}

if (incompletePayments.length > 0) {
      return res.status(409).json({
        error: "An incomplete A2U payment already exists. Resolve it first."
      });
    }

    const amount = 0.01;

    paymentId = await pi.createPayment({
      amount,
      memo: "Product Market Testnet A2U test",
      metadata: {
        purpose: "testnet-wallet-verification"
      },
      uid: uid.trim()
    });

    await client.query(
      `INSERT INTO a2u_test_payments
       (uid, amount, payment_id, status)
       VALUES ($1, $2, $3, 'created')`,
      [uid.trim(), amount, paymentId]
    );

    const txid = await pi.submitPayment(paymentId);

    await client.query(
      `UPDATE a2u_test_payments
       SET txid = $1, status = 'submitted'
       WHERE payment_id = $2`,
      [txid, paymentId]
    );

    const completed = await pi.completePayment(paymentId, txid);

    if (
  completed.identifier !== paymentId ||
  Number(completed.amount) !== amount ||
  completed.status?.developer_completed !== true ||
  completed.status?.transaction_verified !== true ||
  completed.status?.cancelled === true ||
  completed.status?.user_cancelled === true ||
  completed.transaction?.verified !== true ||
  completed.transaction?.txid !== txid ||
  completed.direction !== "app_to_user" ||
  completed.network !== "Pi Testnet" ||
  completed.user_uid !== uid.trim()
) {
      throw new Error("A2U completion could not be verified");
    }

    await client.query(
      `UPDATE a2u_test_payments
       SET status = 'completed'
       WHERE payment_id = $1`,
      [paymentId]
    );

    return res.json({
      message: "Testnet A2U payment verified",
      uid: uid.trim(),
      amount,
      paymentId,
      txid,
      status: "completed"
    });

  } catch (error) {
    console.error("A2U error:", error.message);

    if (client && paymentId) {
      await client.query(
        `UPDATE a2u_test_payments
         SET status = 'needs_review'
         WHERE payment_id = $1 AND status != 'completed'`,
        [paymentId]
      ).catch(() => {});
    }

    return res.status(500).json({
      error: "A2U payment failed or needs review. Check server logs."
    });

  } finally {
    if (client) {
      await client.query("SELECT pg_advisory_unlock(824617)").catch(() => {});
      client.release();
    }
  }
});

// Start server
initializeDatabase()
  .then(async () => {
    try {
const result = await pi.getIncompleteServerPayments();
const payments = result?.incomplete_server_payments;

console.log(
  "A2U incomplete payment count:",
  Array.isArray(payments) ? payments.length : "Unexpected response"
);
console.log("A2U response is array:", Array.isArray(payments));
console.log(
  "A2U response keys:",
  payments && typeof payments === "object"
    ? Object.keys(payments)
    : []
);
    } catch (error) {
      console.error("A2U status check failed:", error.message);
    }

    app.listen(PORT, () => {
      console.log(`Product Market running on port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error("Database initialization failed:", error.message);
    process.exit(1);
  });
