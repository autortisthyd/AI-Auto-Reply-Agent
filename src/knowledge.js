// Up to this many characters, the agent reads every document in full. Above it, only the
// parts that match the question are sent, which keeps replies fast and affordable.
export const FULL_READ_LIMIT = 60_000;
const PART_SIZE = 1_500;
const BEST_MATCHES = 12;
const CONTENTS_LINE = /(?:\.\s?){8,}/;

export const needsSearch = (documents) =>
  documents.reduce((total, d) => total + d.text.length, 0) > FULL_READ_LIMIT;

export function splitIntoParts(text) {
  const parts = [];
  let part = '';
  for (const line of text.split('\n')) {
    for (let i = 0; i === 0 || i < line.length; i += PART_SIZE) {
      const piece = line.slice(i, i + PART_SIZE);
      if (part && part.length + piece.length > PART_SIZE) {
        parts.push(part);
        part = '';
      }
      part += (part ? '\n' : '') + piece;
    }
  }
  if (part.trim()) parts.push(part);
  return parts;
}

export const words = (text) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

// Words customers use, in English, Telugu and Hindi, and what they mean in a business document.
const MEANINGS = [
  ['where address adress location loc directions route ekkada ekada kahan kaha kidhar ఎక్కడ అడ్రస్ లొకేషన్ elli ellide ಎಲ್ಲಿ ಎಲ್ಲಿದೆ ವಿಳಾಸ ಲೊಕೇಶನ್ कहाँ कहां पता लोकेशन', 'address location directions map studio shop'],
  ['price prices cost rate charge charges amount entha enta dhara kitna kitne kitni ధర రేటు ఎంత eshtu ಎಷ್ಟು ಬೆಲೆ ದರ ರೇಟ್ कितना कितने कीमत दाम रेट', 'price cost quote'],
  ['open opening close closed timing timings hours sunday eppudu kab aadivaram ravivar టైమింగ్స్ ఎప్పుడు कब टाइमिंग', 'opening hours monday saturday'],
  ['number phone mobile call contact whatsapp నంబర్ ఫోన్ వాట్సాప్ ನಂಬರ್ ಫೋನ್ ವಾಟ್ಸಾಪ್ नंबर फोन व्हाट्सएप', 'phone whatsapp call contact'],
  ['warranty warrenty waranty guarantee guaranty వారంటీ గ్యారంటీ ವಾರಂಟಿ ಗ್ಯಾರಂಟಿ वारंटी गारंटी', 'warranty years'],
  ['book booking appointment slot బుకింగ్ बुकिंग', 'booking appointment visit'],
  ['bike bikes scooty scooter motorcycle బైక్ ಬೈಕ್ बाइक', 'bike motorcycle scooter'],
  ['car cars కారు కార్ ಕಾರು ಕಾರ್ कार गाड़ी', 'car'],
  ['sunfilm sunfilms tint tints tinting సన్‌ఫిల్మ్ సన్ఫిల్మ్ सनफिल्म', 'sun film window'],
  ['సిరామిక్ సెరామిక్ सिरेमिक सिरामिक', 'ceramic'],
  ['కోటింగ్ कोटिंग', 'coating'],
  ['పీపీఎఫ్ पीपीएफ ಪಿಪಿಎಫ್', 'ppf paint protection film'],
].map(([said, meant]) => [new Set(said.split(' ')), meant.split(' ')]);
const SMALL_TALK = new Set(('hi hii hello hey hai namaste namaskaram good morning afternoon evening thanks thank you tq ok okay yes no sir madam bro anna ' +
  'హాయ్ హలో నమస్తే ధన్యవాదాలు हाय हेलो नमस्ते धन्यवाद').split(' '));

// Everyday words that say nothing about the topic.
const FILLER = new Set(('మీ మా నా నాకు మీరు ఉంది ఉందా ఉన్నాయి ఉన్నాయా చెప్పండి కావాలి ఇవ్వండి అండి షాప్ షాపు ' +
  'आप आपका आपकी आपके मेरा मेरी मेरे मुझे है हैं क्या का की के में को से और बताओ बताइए चाहिए दुकान शॉप').split(' '));

function buildIndex(documents) {
  const parts = documents.flatMap((d) => {
    const body = d.text.split('\n').filter((line) => !CONTENTS_LINE.test(line)).join('\n');
    return splitIntoParts(body).map((text, order) => {
      const counts = new Map();
      const all = words(`${d.name} ${text}`);
      for (const w of all) counts.set(w, (counts.get(w) ?? 0) + 1);
      return { id: d.id, name: d.name, text, order, counts, length: all.length };
    });
  });
  const partsWith = new Map();
  for (const p of parts) for (const w of p.counts.keys()) partsWith.set(w, (partsWith.get(w) ?? 0) + 1);
  return { parts, partsWith };
}

// True when the two words differ by one letter added, dropped or changed.
function nearlySame(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

export const findRelevant = (documents, query) =>
  rank(buildIndex(documents), new Map(words(query).map((w) => [w, 1])));

// Finds matching parts straight from the customer's own words, without asking an AI.
// Returns null when the words are not understood well enough and an AI should help.
export function quickSearch(documents, history) {
  const asked = history.filter((m) => m.author === 'customer').map((m) => words(m.text));
  const latest = asked.at(-1) ?? [];
  const isSmallTalk = latest.every((w) => SMALL_TALK.has(w));
  if (isSmallTalk && asked.length < 2) return [];

  const index = buildIndex(documents);
  const terms = new Map();
  let understood = false;
  const add = (term, weight) => terms.set(term, Math.max(terms.get(term) ?? 0, weight));
  const read = (list, weight) => {
    for (const w of list) {
      if (SMALL_TALK.has(w) || FILLER.has(w)) continue;
      const meaning = MEANINGS.find(([said]) => said.has(w));
      meaning?.[1].forEach((m) => add(m, weight * 0.7));
      const count = index.partsWith.get(w) ?? 0;
      if (count) add(w, weight);
      // Not in the documents: perhaps a spelling mistake.
      else if (!meaning && w.length >= 5) for (const known of index.partsWith.keys()) if (nearlySame(w, known)) { add(known, weight * 0.8); understood = true; }
      if (meaning || (count && count < index.parts.length / 3)) understood = true;
      else if (!count && /[^\p{Script=Latin}\p{N}]/u.test(w)) return false;
    }
    return true;
  };
  if (!read(latest, 1)) return null;
  // Earlier questions say what "it" is in a follow-up such as "and the warranty?".
  for (const earlier of asked.slice(-3, -1)) read(earlier, 0.4);
  return understood || isSmallTalk ? rank(index, terms) : null;
}

// Ranks parts with BM25: rare words count more, and long parts get no advantage. Each match brings
// the parts beside it, so a price or warranty keeps the product name written just above it.
function rank({ parts, partsWith }, terms) {
  if (!parts.length) return [];
  const average = parts.reduce((sum, p) => sum + p.length, 0) / parts.length;
  const weights = [...terms].filter(([t]) => t.length > 1 || /\p{N}/u.test(t)).map(([t, weight]) => {
    const count = partsWith.get(t) ?? 0;
    return [t, weight * Math.log(1 + (parts.length - count + 0.5) / (count + 0.5))];
  });
  const score = (p) => weights.reduce((sum, [t, weight]) => {
    const n = p.counts.get(t) ?? 0;
    return sum + weight * (n * 2.2) / (n + 1.2 * (0.25 + 0.75 * p.length / average));
  }, 0);

  const chosen = new Set();
  parts.map((p, index) => ({ index, score: score(p) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, BEST_MATCHES)
    .forEach(({ index }) => {
      for (const i of [index - 1, index, index + 1]) if (parts[i]?.id === parts[index].id) chosen.add(i);
    });

  // Neighbouring parts are joined back together.
  const found = [];
  let previous = -2;
  for (const i of [...chosen].sort((a, b) => a - b)) {
    const { id, name, text } = parts[i];
    if (i === previous + 1 && found.at(-1).id === id) found.at(-1).text += `\n${text}`;
    else found.push({ id, name, text });
    previous = i;
  }
  return found;
}
