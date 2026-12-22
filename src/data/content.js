// Default site content, seeded into the store on first start and editable from the admin panel.
// PLACEHOLDERS - offer terms, coupon values, testimonials and the Shopify URL must be
// confirmed by the client.

export const settings = {
  key: "site",
  siteName: "Mirasha",
  domain: "https://www.mirasha.in",
  whatsappNumber: "919899491916", // international format, digits only
  whatsappMessage: "Hi Mirasha! I'd like to know more about your products.",
  instagramUrl: "https://www.instagram.com/mirasha.wellness/",
  supportEmail: "diyamonga25@gmail.com",
  supportPhone: "+91 98994 91916",
  freeShippingAbove: 499,
  shippingFee: 49,
  dispatchNote: "Ships within 24 hours",
  deliveryNote: "Delivered in 2-5 working days across India",
  returnNote: "7-day returns on unopened products",
  popup: {
    active: true, eyebrow: "Welcome to Mirasha", title: "10% off your first order", text: "Use this code when you check out.", code: "WELCOME10",
    button: "Shop now", link: "/shop", image: "", delay: 3, repeat: "daily",
  },
};

export const offers = [
  { title: "Flat 10% off your first order", detail: "Use code WELCOME10 at checkout", code: "WELCOME10", link: "/shop", active: true, order: 1 },
  { title: "Free delivery on orders above ₹499", detail: "Across India, no code needed", code: "", link: "/shop", active: true, order: 2 },
  { title: "Save up to 35% with combos", detail: "Curated bundles for every goal", code: "", link: "/offers", active: true, order: 3 },
  { title: "Extra 15% off when you buy any 3", detail: "Use code TRIO15", code: "TRIO15", link: "/shop", active: true, order: 4 },
  { title: "₹200 off on orders above ₹1,999", detail: "Use code FLAT200", code: "FLAT200", link: "/shop", active: true, order: 5 },
];

export const coupons = [
  { code: "WELCOME10", type: "percent", value: 10, minOrder: 0, minItems: 0, firstOrderOnly: true, active: true, description: "10% off your first order" },
  { code: "TRIO15", type: "percent", value: 15, minOrder: 0, minItems: 3, firstOrderOnly: false, active: true, description: "15% off when you buy 3 or more items" },
  { code: "FLAT200", type: "flat", value: 200, minOrder: 1999, minItems: 0, firstOrderOnly: false, active: true, description: "₹200 off orders above ₹1,999" },
];

// Placeholder reviews - replace with verified customer reviews before launch.
export const testimonials = [
  { name: "Customer name", city: "Delhi", product: "Shilajit Resin", rating: 5, quote: "The Shilajit resin is the real thing. I've noticed a steady difference in my energy through the day.", active: true, order: 1 },
  { name: "Customer name", city: "Gurugram", product: "Apple Cider Dissolving Tablet", rating: 5, quote: "Finally an apple cider vinegar I actually enjoy taking. One tablet in water every morning.", active: true, order: 2 },
  { name: "Customer name", city: "Noida", product: "Magnesium Gummies", rating: 5, quote: "The magnesium gummies have become part of my bedtime routine. Lovely taste, too.", active: true, order: 3 },
  { name: "Customer name", city: "Faridabad", product: "Rosemary Oil", rating: 5, quote: "Three months of rosemary oil twice a week and my hair feels thicker. The dropper makes it easy.", active: true, order: 4 },
  { name: "Customer name", city: "Delhi", product: "Glow From Within", rating: 4, quote: "The collagen and sea buckthorn combo is now my daily routine. Skin feels more hydrated.", active: true, order: 5 },
  { name: "Customer name", city: "Ghaziabad", product: "Multivitamin Gummies", rating: 5, quote: "My kids steal these! A tasty way for the whole family to get their vitamins.", active: true, order: 6 },
];

// Reels from instagram.com/mirasha.wellness (official embeds). Add customer videos from the admin panel.
export const videos = [
  { kind: "instagram", url: "https://www.instagram.com/reel/C0luCKZSl0B/", title: "Mirasha on Instagram", active: true, order: 1 },
  { kind: "instagram", url: "https://www.instagram.com/reel/C0LiUbeSFR9/", title: "Mirasha on Instagram", active: true, order: 2 },
  { kind: "instagram", url: "https://www.instagram.com/reel/CzgapIiSNc2/", title: "Mirasha on Instagram", active: true, order: 3 },
  { kind: "instagram", url: "https://www.instagram.com/reel/CzElBDaS5NX/", title: "Mirasha on Instagram", active: true, order: 4 },
  { kind: "instagram", url: "https://www.instagram.com/reel/CxlNxEWySZW/", title: "Mirasha on Instagram", active: true, order: 5 },
];

// Extra knowledge for the AI assistant (shipping, returns, brand). Products and blog posts
// are indexed automatically; add more documents from the admin panel.
export const knowledge = [
  {
    title: "Shipping and delivery",
    body: "Mirasha delivers across India. Delivery is free on orders above ₹499; below that a ₹49 shipping fee applies. Orders are usually dispatched within 24 hours and delivered in 2–5 working days depending on the pincode.",
  },
  {
    title: "Returns and refunds",
    body: "Unopened products can be returned within 7 days of delivery. If a product arrives damaged, contact support with a photo within 48 hours and we will replace it. Refunds go back to the original payment method within 5–7 working days. (Placeholder policy - confirm with Mirasha.)",
  },
  {
    title: "About Mirasha",
    body: "Mirasha - The Art of Inner Harmony - is a premium Ayurvedic and modern wellness brand from Delhi NCR, India. The range includes Shilajit resin, honey sticks and gummies, multivitamin and magnesium gummies, collagen and vitamin B12 capsules, apple cider vinegar and ACV moringa dissolving tablets, rosemary oil, sea buckthorn juice and sugar-free powder, plus money-saving combos.",
  },
  {
    title: "Contact",
    body: "You can reach Mirasha on WhatsApp at +91 98994 91916, by email at diyamonga25@gmail.com, or on Instagram @mirasha.wellness.",
  },
];
