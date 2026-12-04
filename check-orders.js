
const axios = require("axios");
const admin = require("firebase-admin");

const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: process.env.FIREBASE_DATABASE_URL,
});

const db = admin.database();
const messaging = admin.messaging();

const MAGENTO_URL = process.env.MAGENTO_BASE_URL;
const MAGENTO_TOKEN = process.env.MAGENTO_TOKEN;

const STATE_PATH = "order_notifications";
const LOOKBACK_MS = 10 * 60 * 1000;

function magentoDate(date) {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

async function getOrders(fromDate) {
  const allOrders = [];
  let page = 1;

  while (true) {
    const response = await axios.get(
      `${MAGENTO_URL}/rest/V1/orders`,
      {
        headers: {
          Authorization: `Bearer ${MAGENTO_TOKEN}`,
        },
        params: {
          "searchCriteria[filter_groups][0][filters][0][field]":
            "created_at",
          "searchCriteria[filter_groups][0][filters][0][value]":
            magentoDate(fromDate),
          "searchCriteria[filter_groups][0][filters][0][condition_type]":
            "gteq",
          "searchCriteria[sortOrders][0][field]": "created_at",
          "searchCriteria[sortOrders][0][direction]": "ASC",
          "searchCriteria[pageSize]": 100,
          "searchCriteria[currentPage]": page,
          fields:
            "items[entity_id,increment_id,created_at,grand_total,currency_code]"
        },
        timeout: 20000,
      }
    );

    const orders = response.data.items || [];
    allOrders.push(...orders);

    if (orders.length < 100) break;

    page++;

    if (page > 20) {
      throw new Error("Order pagination limit reached");
    }
  }

  return allOrders;
}

async function main() {
  if (!MAGENTO_URL || !MAGENTO_TOKEN) {
    throw new Error("Magento credentials are missing");
  }

  const stateRef = db.ref(STATE_PATH);
  const stateSnapshot = await stateRef.child("lastCheckedAt").get();

  const now = Date.now();

  // First run: establish a starting point.
  // Do not send notifications for historical orders.
  if (!stateSnapshot.exists()) {
    await stateRef.child("lastCheckedAt").set(now);
    console.log("Initial checkpoint created. No historical orders notified.");
    return;
  }

  const lastCheckedAt = Number(stateSnapshot.val());
  const fromDate = new Date(lastCheckedAt - LOOKBACK_MS);

  console.log("Checking Magento orders since:", fromDate.toISOString());

  const orders = await getOrders(fromDate);

  for (const order of orders) {
    const orderId = String(order.entity_id);

    if (!orderId || orderId === "undefined") continue;

    const createdAt = Date.parse(order.created_at);

    if (!Number.isFinite(createdAt)) {
      throw new Error(`Invalid created_at for order ${orderId}`);
    }

    // Do not notify orders older than the last checkpoint.
    if (createdAt < lastCheckedAt) continue;

    const markerRef = stateRef.child("notified").child(orderId);
    const marker = await markerRef.get();

    if (marker.exists()) continue;

    const amount = Number(order.grand_total || 0);
    const currency = order.currency_code || "GBP";

    const message = {
      topic: "admin_orders",
      notification: {
        title: "New Order Received! 🎉",
        body: `Order #${order.increment_id} - ${currency} ${amount.toFixed(2)}`,
      },
      data: {
        type: "new_order",
        order_id: orderId,
        increment_id: String(order.increment_id),
        amount: amount.toFixed(2),
        currency: String(currency),
      },
      android: {
        priority: "high",
      },
      apns: {
        payload: {
          aps: {
            sound: "default",
          },
        },
      },
    };

    await messaging.send(message);

    // Save only after FCM accepts the message.
    await markerRef.set({
      order_id: orderId,
      increment_id: String(order.increment_id),
      notified_at: admin.database.ServerValue.TIMESTAMP,
    });

    console.log("Notification sent for:", order.increment_id);
  }

  // Advance checkpoint only after successful processing.
  await stateRef.child("lastCheckedAt").set(now);

  console.log(`Completed. Orders examined: ${orders.length}`);
}

main()
  .catch((error) => {
    console.error(
      "Order checker failed:",
      error.response?.data || error.message
    );

    process.exitCode = 1;
  })
  .finally(async () => {
    await admin.app().delete();
    console.log("Firebase connection closed.");
  });
