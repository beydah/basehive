// Documents, memories and queues of the sample shop. Everything is invented; addresses end in example.com.
// Times are hours before the visit, so that the story is always fresh.

/** source, title, hours since added, hours since updated, parts: [heading, text] */
export const DOCUMENTS = [
  [
    "help/returns.md",
    "Returns and refunds",
    1900,
    310,
    [
      [
        "Time limit",
        "You can send back anything within 30 days after it arrived. Plants may have been watered and repotted, but they have to be alive. If a plant arrives damaged, write to us within three days and add a photo; then you do not have to send anything back.",
      ],
      [
        "Costs",
        "We pay for the return if we sent the wrong thing or if it arrived damaged. In all other cases the return costs 4.90 euros, which we take off the refund.",
      ],
      [
        "Refund",
        "The refund goes to the card or account you paid with. It leaves us within two working days after the parcel reached our warehouse; banks need up to five more days to show it.",
      ],
      [
        "What cannot be returned",
        "Seeds from an opened bag, gift cards and plants that were cut to order cannot be returned. This does not change your rights if something is broken.",
      ],
    ],
  ],
  [
    "help/shipping.md",
    "Shipping and delivery",
    1900,
    120,
    [
      [
        "Delivery time",
        "Orders placed before noon leave the same day. Parcels take two to three working days. Plants do not travel over the weekend: an order from Thursday afternoon leaves on Monday.",
      ],
      [
        "Costs",
        "Shipping costs 5.90 euros and is free above 60 euros. Large plants and pots from 40 cm are bulky goods and cost 14 euros, also above 60 euros.",
      ],
      [
        "Cold and heat",
        "Below 2 degrees we add a heat pack to every parcel with plants. If more than 32 degrees are forecast we wait and write you an email.",
      ],
      [
        "Nobody at home",
        "The carrier leaves the parcel with a neighbour or brings it to a pickup point. Please collect plants within a day, they need light and air.",
      ],
    ],
  ],
  [
    "care/indoor-plants.md",
    "Care guide: indoor plants",
    1500,
    1500,
    [
      [
        "Watering",
        "More houseplants die from too much water than from too little. Push a finger two centimetres into the soil: if it is dry, water until some runs out of the pot, then empty the saucer after ten minutes.",
      ],
      [
        "Light",
        "Bright without direct sun fits most plants. Snake plant and aloe manage with a window to the north; cactus and olive need the brightest place you have.",
      ],
      [
        "Yellow leaves",
        "A few yellow leaves at the bottom are normal. Many at once usually mean wet roots: take the plant out of the pot, cut off brown roots and put it into fresh, dry soil.",
      ],
      [
        "Winter",
        "From November to February most plants rest. Water half as often, do not feed them, and keep them away from the radiator.",
      ],
      [
        "Pets",
        "Peace lily, monstera and rubber plant are toxic for cats and dogs. Safe choices are Boston fern and most cactus plants without long spines.",
      ],
    ],
  ],
  [
    "care/pots.md",
    "Which pot and which soil",
    1100,
    1100,
    [
      [
        "Size",
        "A new pot should be two to four centimetres wider than the old one. In a pot that is much too large the soil stays wet and the roots rot.",
      ],
      [
        "Material",
        "Terracotta breathes and dries quickly, which is good for cactus and lavender. Glazed pots keep water longer; they need a hole at the bottom.",
      ],
      [
        "Soil",
        "Use loose soil with a third of perlite or sand for cactus and aloe. Everything else is fine with good potting soil. Garden soil is too heavy for pots.",
      ],
    ],
  ],
  [
    "team/customer-emails.md",
    "How we write to customers",
    700,
    96,
    [
      [
        "Tone",
        "Friendly, short, no jargon. Say what happens next and when. Use the first name if the customer did, and never blame the carrier.",
      ],
      [
        "Complaints",
        "First say sorry, then solve it. Everybody in support may replace a product or refund up to 50 euros without asking. Above that, ask the shift lead.",
      ],
      [
        "Signature",
        "Sign with your first name and “Demo shop”. Opening hours and the link to the help pages are added by the template.",
      ],
    ],
  ],
  [
    "team/warehouse.txt",
    "Warehouse handbook",
    0.02,
    0.02,
    [
      [
        "Receiving plants",
        "Open every box within an hour. Check for pests under the leaves, water dry plants and put them under the grow lights before you book them in.",
      ],
      [
        "Packing",
        "One plant per box up to 40 cm. Wrap the pot, not the leaves. Put the care card on top so that it is the first thing the customer sees.",
      ],
      [
        "Fragile pots",
        "Glazed pots get two layers of paper and a double box. Write the order number on the inner box too; that saves time if the outer one tears.",
      ],
      [
        "Stock counts",
        "Count the shelf of the week on Friday before noon. Differences above three pieces go to the shift lead, smaller ones are corrected directly with the reason “correction”.",
      ],
      [
        "Deliveries from growers",
        "Growers deliver on Tuesday and Friday before nine. Compare the delivery note with the order; missing trays are noted on the same day.",
      ],
      [
        "Waste",
        "Dead plants and soil go into the green container, broken clay into the grey one. Film is collected by colour and picked up every second Monday.",
      ],
    ],
  ],
];

// Words that mean something similar: with them the demo imitates a search by meaning.
export const MEANINGS = [
  "refund refunds money back repay reimburse paid card account bank",
  "return returns send sent exchange give wrong",
  "ship shipping shipped deliver delivery delivered parcel parcels carrier package arrive arrives arrived post",
  "price prices cost costs euro euros free cheap expensive pay fee discount coupon",
  "water watering watered wet dry rot drown thirsty",
  "light sun sunny window bright dark shade lights",
  "yellow sick dying dead die brown leaves damaged broken pests ill problem",
  "winter cold frost heat hot summer degrees weather radiator",
  "cat cats dog dogs pet pets toxic poison poisonous safe animal animals",
  "pot pots terracotta glazed clay size wider repot repotted",
  "soil perlite sand earth compost ground",
  "email emails write answer answers tone letter mail message reply short friendly language sentences",
  "complaint complaints angry sorry unhappy customer customers support",
  "pack packing packed box wrap fragile warehouse stock shelf count",
  "time days day long fast quick when deadline week weekend hours monday friday",
  "database table tables sql migration migrations policy policies index schema postgres",
  "deploy release code test tests branch project copy typescript pull",
  "report reports numbers revenue week chart sales",
];

const [ME, ALEX, CHARLIE, ROBIN, TEAM] = ["root", "Alex Rowan", "Charlie Birch", "robin.staff@example.com", "team"],
  [CODE, CHAT, EDITOR, SHOP, MAILS] = [
    "Claude Code",
    "Claude Desktop",
    "Cursor",
    "Shop assistant",
    "Order mails (n8n)",
  ];
/**
 * person, agent, kind, topic, text, said by, importance, days since, hours since used, times used, more
 * more: same / against: group of duplicates or of contradictions; old: it was replaced after so many days
 */
// prettier-ignore
export const MEMORIES = [
  // the visitor
  [ME, CODE, "rule", "migrations", "Show the SQL and wait for my yes before a migration runs on demo-shop.", "person", 5, 41, 3, 37],
  [ME, CODE, "preference", "answers", "Keep answers short: the result first, details only when I ask.", "person", 4, 44, 2, 58, { same: "short" }],
  [ME, CHAT, "preference", "answer length", "Prefers short answers with the result at the top.", "agent", 3, 20, 30, 6, { same: "short" }],
  [ME, CHAT, "preference", "language", "Write reports in English, but use the Turkish names of the plants in brackets.", "person", 3, 33, 50, 9],
  [ME, CODE, "fact", "test copy", "Structure changes are tried in the project demo-shop-test first.", "person", 4, 30, 26, 14],
  [ME, CODE, "fact", "editor", "Uses TypeScript with strict mode in all projects.", "agent", 2, 28, 75, 5],
  [ME, CHAT, "event", "", "Asked for a comparison of spring and summer sales; the chart by week was the one to keep.", "agent", 2, 12, null, 0],
  [ME, CHAT, "summary", "weekly report", "The weekly report has four parts: revenue, best sellers, returns, low stock. Mondays before nine.", "agent", 4, 9, 20, 3, { confirmed: true }],
  [ME, EDITOR, "preference", "code style", "No abbreviations in names of functions and columns.", "person", 3, 25, 48, 11],
  [ME, CHAT, "fact", "holiday", "Is away from 12 to 23 January; Alex Rowan decides in that time.", "person", 3, 2, null, 0, { expires: 21 }],
  [ME, CODE, "fact", "node version", "The web shop runs on Node 24.", "agent", 2, 16, 40, 8, { versions: 2 }],
  [ME, CODE, "fact", "node version", "The web shop runs on Node 22.", "agent", 2, 60, 420, 12, { old: 44 }],
  // the whole team
  [TEAM, "", "rule", "prices", "Prices are always shown with tax and in euros.", "person", 5, 52, 1, 96],
  [TEAM, "", "rule", "customer data", "Never put names, addresses or emails of customers into a prompt for another service.", "person", 5, 52, 4, 71],
  [TEAM, "", "rule", "tone", "Write to customers in a friendly and short way, without exclamation marks.", "person", 4, 47, 2, 64],
  [TEAM, "", "fact", "free shipping", "Shipping is free above 60 euros, except for bulky goods.", "person", 4, 5, 2, 18],
  [TEAM, "", "fact", "opening hours", "Support answers Monday to Friday, 9 to 17.", "person", 3, 40, 9, 33],
  // Alex
  [ALEX, CODE, "rule", "production", "Nothing is deployed on Fridays after noon.", "person", 4, 38, 90, 7],
  [ALEX, CODE, "fact", "policies", "Every new table needs policies before the app may use it.", "person", 4, 36, 28, 19],
  [ALEX, CODE, "fact", "stock moves", "Row level security of stock_moves is off on purpose until the old numbers are loaded.", "agent", 4, 18, null, 0],
  [ALEX, CODE, "preference", "commits", "One commit per change, with a sentence that says why.", "person", 3, 35, 28, 24],
  [ALEX, EDITOR, "preference", "tests", "Write the test first, then the function.", "agent", 2, 31, 100, 4],
  [ALEX, EDITOR, "fact", "database", "The function place_order creates the order and its items in one step.", "document", 3, 22, 52, 9, { source: "docs/orders.md" }],
  [ALEX, CHAT, "fact", "suppliers", "Growers deliver on Tuesday and Friday before nine.", "person", 3, 27, 70, 6, { same: "growers" }],
  [ALEX, CHAT, "preference", "numbers", "Likes tables more than charts.", "agent", 2, 24, null, 0],
  [ALEX, CHAT, "event", "", "The price list of spring was approved on the call with the growers.", "agent", 2, 50, null, 0],
  [ALEX, CHAT, "summary", "summer campaign", "The summer campaign runs in June with SUMMER25; balcony boxes and lavender are in front.", "agent", 3, 46, 300, 2],
  [ALEX, CODE, "fact", "deploy time", "A deployment takes about four minutes.", "agent", 1, 34, null, 0],
  [ALEX, CODE, "fact", "error budget", "Seems to accept up to one percent of failed requests.", "agent", 2, 15, null, 0],
  [ALEX, CHAT, "fact", "meetings", "Has the planning call every Wednesday at ten.", "person", 2, 29, 60, 5],
  // Charlie
  [CHARLIE, CODE, "rule", "schema", "Column names are English, lowercase, with underscores.", "person", 4, 45, 12, 29],
  [CHARLIE, CODE, "preference", "answers", "Explain SQL step by step, with an example row.", "person", 3, 42, 15, 22],
  [CHARLIE, CODE, "fact", "wishlists", "The table wishlists is only in demo-shop-test so far.", "agent", 3, 5, 21, 3],
  [CHARLIE, CODE, "fact", "slow query", "The monthly revenue is slow because created_at is turned into text.", "agent", 3, 11, 33, 2, { confirmed: true }],
  [CHARLIE, EDITOR, "preference", "format", "Two spaces, double quotes, 120 characters per line.", "person", 2, 39, 8, 41],
  [CHARLIE, EDITOR, "fact", "images", "Pictures of products are at most 1600 pixels wide.", "document", 2, 26, 110, 4, { source: "docs/images.md" }],
  [CHARLIE, EDITOR, "event", "", "Gift wrap was added as a column of products and not as a product.", "agent", 2, 5, null, 0],
  [ALEX, CODE, "fact", "suppliers", "The growers come on Tuesdays and Fridays before 9 in the morning.", "agent", 2, 13, null, 0, { same: "growers" }],
  [CHARLIE, CHAT, "preference", "tone", "Wants drafts for emails in two versions.", "agent", 2, 19, 140, 2],
  [CHARLIE, CODE, "fact", "test data", "Test orders use the address test@example.com.", "person", 3, 37, 64, 13],
  [CHARLIE, CODE, "fact", "editor", "Probably works on a Windows laptop.", "agent", 1, 43, null, 0],
  // Robin, who works in the shop and talks to its own assistant
  [ROBIN, SHOP, "preference", "language", "Answer in plain English, Robin reads on the phone.", "person", 3, 32, 5, 48],
  [ROBIN, SHOP, "fact", "free shipping", "Free shipping starts at 50 euros.", "agent", 3, 31, 6, 21, { against: "shipping" }],
  [ROBIN, SHOP, "fact", "shipping costs", "Shipping is free above 60 euros.", "document", 3, 24, 6, 12, { against: "shipping", source: "help/shipping.md" }],
  [ROBIN, SHOP, "fact", "delivery time", "Parcels take two to three working days.", "document", 3, 29, 7, 30, { against: "delivery", source: "help/shipping.md" }],
  [ROBIN, SHOP, "fact", "delivery time", "Delivery takes five working days since the carrier changed.", "agent", 3, 6, 9, 4, { against: "delivery" }],
  [ROBIN, SHOP, "event", "allergy of a customer", "The customer of order 1042 is pregnant and allergic to nuts; asked for plants that are safe.", "agent", 3, 8, null, 0, { sensitive: true }],
  [ROBIN, SHOP, "fact", "shift", "Works Tuesday to Saturday, from 8 to 16.", "person", 2, 30, 11, 17],
  [ROBIN, SHOP, "preference", "stock", "Name the shelf together with the product.", "person", 3, 21, 10, 26],
  [ROBIN, SHOP, "fact", "refunds", "May refund up to 50 euros without asking.", "document", 4, 28, 27, 15, { source: "team/customer-emails.md" }],
  [ROBIN, SHOP, "event", "", "A pallet of terracotta pots arrived with cracks; 14 pieces were written off.", "agent", 2, 10, null, 0],
  [ROBIN, SHOP, "fact", "best seller", "Customers ask most often for plants that are safe for cats.", "agent", 2, 14, 55, 3],
  [ROBIN, MAILS, "rule", "order mails", "No email to customers between 21 and 7.", "person", 4, 23, 13, 62],
  [ROBIN, MAILS, "fact", "order mails", "The mail “your plants are on the way” is sent when the status becomes shipped.", "document", 3, 23, 13, 61, { source: "team/customer-emails.md" }],
  [ROBIN, MAILS, "fact", "weather", "Parcels with plants wait if more than 32 degrees are forecast.", "document", 3, 23, 400, 2, { source: "help/shipping.md" }],
  [ROBIN, MAILS, "event", "", "The mail of 14 December went out twice because the workflow was started by hand.", "agent", 2, 18, null, 0],
  [ROBIN, SHOP, "preference", "answers", "Seems to prefer lists with at most five entries.", "agent", 2, 4, 30, 2],
];

/** name, open to users, archived, oldest waiting (seconds), messages that wait, messages in progress */
export const QUEUES = [
  ["order_mails", false, 340, 95, 12, 2],
  ["product_images", false, 58, 0, 0, 0],
  ["review_checks", true, 127, 1840, 4, 0],
];
const NAMES = ["Monstera", "Lavender", "Blue glazed pot", "Olive tree", "Watering can", "Small cactus"];
/** The content of a message; n makes every one a little different. */
export const messageOf = (queue, n) =>
  ({
    order_mails: {
      template: ["order_received", "shipped", "ask_for_review"][n % 3],
      order: 1000 + n,
      to: `customer${(n % 40) + 1}@example.com`,
      items: [{ name: NAMES[n % 6], quantity: 1 + (n % 3) }],
    },
    product_images: { bucket: "product-images", path: `plants/new-${n}.png`, widths: [400, 800, 1600] },
    review_checks: { review: 60 + n, stars: 1 + (n % 5), reason: n % 2 ? "contains a link" : "new customer" },
  })[queue] ?? { n };
