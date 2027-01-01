// How the website works, for the assistant. Searched together with products and the journal.
// `pages` are the buttons that go with an answer (see ./pages.js). Keep this true to the website.
import { collection } from "../store/index.js";
import { shopPolicies } from "../shopify.js";

const plain = (html) =>
  String(html ?? "")
    .replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

let policies = { at: 0, value: {} };
async function shopTexts() {
  if (Date.now() - policies.at > 60_000) policies = { at: Date.now(), value: (await shopPolicies()) ?? {} };
  return policies.value;
}
/** Read the policies again next time, after a change in the shop. */
export const forgetPolicies = () => void (policies = { at: 0, value: {} });

export async function siteGuide() {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  const own = await shopTexts();
  const free = s.freeShippingAbove ?? 799;
  const fee = s.shippingFee ?? 69;
  const contact = [s.whatsappNumber && `WhatsApp +${s.whatsappNumber}`, s.supportPhone && `phone ${s.supportPhone}`, s.supportEmail && `email ${s.supportEmail}`, s.instagramUrl && `Instagram ${s.instagramUrl}`].filter(Boolean).join(", ");
  // The same text the policy pages show: Shopify's, else the website's own (in the page's order) with the parts an admin rewrote there.
  const typed = Object.fromEntries((await collection("page_content").find({})).filter((d) => typeof d.value === "string").map((d) => [d.key, d.value]));
  // other text an admin rewrote on the pages (the policies are used below)
  const rewritten = Object.entries(typed).filter(([k, v]) => !k.startsWith("policy.") && v.trim()).map(([, v]) => plain(v)).join(" | ").slice(0, 4000);
  const business = [["Registered business name", s.businessName], ["Registered address", s.businessAddress], ["GSTIN", s.gstin], ["FSSAI licence", s.fssai], ["Grievance officer", s.grievanceOfficer], ["Started in", s.foundedYear], ["Founded by", s.founderName]].filter(([, v]) => String(v ?? "").trim()).map(([k, v]) => `${k}: ${v}.`).join(" ");
  const policy = (key, slug, parts) => (own[key]?.body ? plain(own[key].body).slice(0, 3000) : parts.map((text, i) => typed[`policy.${slug}.${i}.body`] ?? text).join(" "));
  const reportTime = String(s.damageWindow ?? "").trim() || "24-48 hours";
  const times = [s.dispatchNote, s.deliveryNote].map((l) => String(l ?? "").trim().replace(/\.$/, "")).filter(Boolean).map((l) => `${l}. `).join("");
  return [
    { title: "Finding products: search and filters", pages: ["shop"], text: "Type in the search bar at the top of every page, on the shop page the products narrow down as you type. It understands everyday words, Hindi words and spelling mistakes, for example 'hair fall' or 'neend'. On the shop page you can also choose a category, sort by price or popularity, and show only products in stock." },
    { title: "How to place an order", pages: ["shop", "cart", "checkout"], text: "Open a product, choose the size, then press Add to cart or Buy now. In the cart you can change quantities and use a coupon. Checkout needs you to be signed in, then you enter or choose a delivery address and continue to the secure payment page. After paying, the order appears in My account under Your orders." },
    { title: "Payment methods and payment safety", pages: ["checkout", "policy_terms"], text: "You pay on the secure payment page, which shows the payment methods available for your order. Card, UPI and bank details are entered only there. Mirasha never sees or stores them, and nobody from Mirasha will ask for a password, card number or one-time code." },
    { title: "Coupons and offers", pages: ["offers", "coupons", "cart"], text: "The Offers page shows current offers. In the cart, open the coupon list to see every coupon, how much it saves on your cart, or why it can't be used yet. One coupon can be used per order. Your coupons are also in My account under Coupons." },
    { title: "Tracking an order", pages: ["orders"], text: "Sign in and open My account, Your orders, then the order. It shows each step: placed, being packed, shipped and delivered. Once the parcel is on its way, the tracking number and a Track parcel button appear there." },
    { title: "Cancelling or changing an order", pages: ["policy_returns", "contact"], text: "Can I cancel my order? No, once an order is placed it can't be cancelled. To change the delivery address or contact details, write to the support team as soon as possible. They will try, depending on whether the order has been packed or sent." },
    { title: "Damaged or wrong item: how to report it and get an exchange", pages: ["orders", "policy_returns", "contact"], text: `Tell us within ${reportTime} of delivery: open the order in My account and choose Report a damaged or wrong item, or write on WhatsApp or by email. Send a clear video of the whole parcel being opened, photos of the outer packaging and the product, and the order number. The team checks them and explains the next steps.` },
    { title: "Shipping policy: delivery areas, delivery charge, cash on delivery and delivery time", pages: ["policy_shipping"], text: policy("shipping", "shipping", ["We deliver across India.", `Delivery is free on orders of ₹${free} or more; below that it costs ₹${fee}. Any charges are shown at checkout.`, "Cash on delivery is available on eligible orders. A COD handling charge applies to orders above ₹500 and is shown at checkout.", `${times}The delivery time depends on the PIN code and location.`, "Tracking details are shared once the order is sent. They also appear in My account, in the order.", "For questions about a delivery, contact the support team."]) },
    { title: "Cancellation, return, exchange and refund policy", pages: ["policy_returns"], text: policy("refund", "returns", ["We don't offer returns or refunds. Exchanges are only for a wrong product or one damaged during shipping.", `Tell us within ${reportTime} of delivery, with a clear video of the whole parcel being opened, photos of the outer packaging and the product, and the order number. The team checks them before an exchange.`, "Ask for an exchange on WhatsApp or by email.", "Refunds are not offered.", "Once placed, an order can't be cancelled. To change the address or contact details, write to the support team as soon as possible; they will try, depending on whether it has been sent."]) },
    { title: "Privacy policy: what we store about you", pages: ["policy_privacy", "security"], text: policy("privacy", "privacy", ["We keep your name, email, mobile number, addresses, orders and messages, including WhatsApp chats.", "We use them to deliver orders and answer you.", "Questions to this assistant are processed by our AI provider.", "We don't sell your data.", "You can change your details in My account.", "We count visits to the website, without names. Google Analytics is used when the shop has switched it on."]) },
    { title: "Terms of use", pages: ["policy_terms"], text: policy("terms", "terms", ["An order is accepted once it is paid for, or confirmed for cash on delivery. After that it can't be cancelled or returned.", "Prices are in Indian rupees and include GST. One coupon can be used per order.", "The information on the website is not medical advice.", "Keep your password and codes to yourself.", "The laws of India apply."]) },
    { title: "Creating an account and signing in", pages: ["sign_in"], text: "Choose Sign in at the top of the page. New customers can create an account there with their name, email, mobile number and a password. If you forgot your password, use Forgot password? on the sign-in page." },
    { title: "Your account: what you can do there", pages: ["account"], text: "My account has your orders, help requests, addresses, products saved for later, coupons, your reviews, personal details, security and help." },
    { title: "Changing personal details or password, signing out other devices", pages: ["details", "security"], text: "Name, mobile number, birthday and offer messages are under Personal details. The password, signing out other devices and deleting the account are under Security & privacy." },
    { title: "Delivery addresses", pages: ["addresses"], text: "Your addresses are saved to your account. Add, change or remove them in My account under Addresses. At checkout you can choose one of them or type a new one, which is saved too." },
    { title: "Saving products for later (wishlist)", pages: ["saved"], text: "Press the heart on a product to save it. Saved products are in My account under Saved for later." },
    { title: "Reviews and ratings: how to review a product", pages: ["my_reviews"], text: "Only customers who bought a product can review it. Give 1 to 5 stars and, if you like, a comment and up to 5 photos, on the product page, in the order, or in My account under My reviews. You can edit your review later. All reviews are shown at the bottom of the product page." },
    { title: "Journal: articles about Ayurveda and wellness", pages: ["journal"], text: "The Journal has articles about Ayurveda, ingredients and daily routines." },
    { title: "Contact and customer support", pages: ["contact", "whatsapp"], text: `Reach the Mirasha team on the Contact page or on WhatsApp${contact ? ` (${contact})` : ""}.${s.supportHours ? ` Hours: ${s.supportHours}.` : ""} For help with one order, open it in My account and choose Get help with this order.` },
    ...(business ? [{ title: "Business details: company, founder, year it started, address, GSTIN, FSSAI licence, grievance officer", pages: ["about", "contact"], text: business }] : []),
    ...(rewritten ? [{ title: "Messages shown on the website", pages: ["home"], text: rewritten }] : []),
    { title: "About this assistant, Mira", pages: ["help"], text: "Mira is an automated assistant, on the website and on WhatsApp. She can explain the website, find products and, when you are signed in, look up your own orders. She can't place or change orders, take payments, or see anyone else's details." },
  ];
}
