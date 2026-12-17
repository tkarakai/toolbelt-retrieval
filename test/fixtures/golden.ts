// A tiny golden set: task-like records and indirect queries (English and Hungarian), each naming the record it means.
export const DOCS = [
  "Pay the venue deposit for the wedding reception. Update: the hall wants 30% by Friday.",
  "Renew passport before the Lisbon trip in March.",
  "Get a plumber quote for the kitchen renovation; the sink pipes leak.",
  "Back up the laptop before installing the macOS update.",
  "Buy milk, bread and eggs.",
  "Find tasks by meaning: retrieval over names, descriptions and updates.",
  "Call the insurance about the car service invoice.",
  "Book the dentist appointment for Mia's check-up.",
  "File the 2026 tax return; collect the bank statements first.",
  "Fix the garden fence after the storm.",
  "Order concert tickets for Saturday's show.",
  "Prepare the quarterly budget review for the team meeting.",
  "Release the plugin update after CI passes.",
  "Pick up Grandma's birthday gift: the photo album.",
  "Sign the apartment lease renewal contract.",
  "Schedule the school trip permission slip for Leo.",
  "Fizesd be a villanyszámlát a hónap végéig.", // pay the electricity bill by the end of the month
  "Vidd el az autót műszaki vizsgára.", // take the car to the MOT / roadworthiness inspection
  "Hívd fel a nagymamát vasárnap.", // call grandma on Sunday
  "Cancel the unused streaming subscription.",
  "Replace the smoke detector batteries.",
  "Send the invoice to the client for November's work.",
  "Research flights and hotels for the summer holiday.",
  "Write the thank-you notes after the wedding.",
];
export const QUERIES: [string, number][] = [
  ["the thing about the down payment for the party place", 0],
  ["travel documents that are expiring", 1],
  ["water leaking under the sink", 2],
  ["make a copy of my computer files", 3],
  ["groceries", 4],
  ["semantic search over my todo items", 5],
  ["the car repair bill and the insurer", 6],
  ["teeth cleaning for my daughter", 7],
  ["paperwork for the tax office", 8],
  ["storm damage in the yard", 9],
  ["the music event on the weekend", 10],
  ["money planning for the next three months", 11],
  ["ship the new version", 12],
  ["present for an elderly relative", 13],
  ["rental agreement", 14],
  ["electricity bill", 16],
  ["car inspection appointment", 17],
  ["phone my grandmother", 18],
  ["villanyszámla", 16],
  ["a bérleti szerződés megújítása", 14], // renewing the rental contract
  ["fogorvos", 7], // dentist
  ["repülőjegy a nyaraláshoz", 22], // plane ticket for the holiday
  ["az esküvői terem előlegét", 0], // the wedding hall's down payment
  ["netflix I don't use", 19],
  ["beeping alarm on the ceiling", 20],
  ["bill my customer", 21],
];
export function score(rank: (q: number) => number[]) {
  let r1 = 0, r3 = 0, mrr = 0; const misses: string[] = [];
  QUERIES.forEach(([q, want], qi) => { const order = rank(qi); const pos = order.indexOf(want); if (pos === 0) r1++; else misses.push(q); if (pos >= 0 && pos < 3) r3++; mrr += pos >= 0 ? 1 / (pos + 1) : 0; });
  const n = QUERIES.length; return { r1: +(r1 / n).toFixed(2), r3: +(r3 / n).toFixed(2), mrr: +(mrr / n).toFixed(3), misses };
}
