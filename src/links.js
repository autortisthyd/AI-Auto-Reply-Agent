// Tappable buttons built from the contact details saved in Settings, never from AI-written text.
export function contactLinks(account) {
  const links = {};
  if (account.whatsapp) links.whatsapp = { title: 'Chat on WhatsApp', url: `https://wa.me/${account.whatsapp.slice(1)}` };
  if (account.phone) links.call = { title: 'Call us', phone: account.phone };
  if (account.map_url) links.map = { title: 'Open in Google Maps', url: account.map_url };
  if (account.website) links.website = { title: 'Visit our website', url: account.website };
  return links;
}

const digits = (text) => text.replace(/\D/g, '');

// The AI picks buttons, and any contact it mentions always gets one. Meta allows three.
export function chooseButtons(account, picked, reply) {
  const links = contactLinks(account);
  const names = new Set(picked);
  const numbers = digits(reply);
  // Whoever is given a number can either call or message.
  if ([account.whatsapp, account.phone].some((n) => n && numbers.includes(digits(n).slice(-10)))) names.add('whatsapp').add('call');
  if (/whats\s?app|వాట్సాప్|ವಾಟ್ಸಾಪ್|व्हाट्सएप/i.test(reply)) names.add('whatsapp');
  return ['map', 'whatsapp', 'call', 'website'].filter((n) => names.has(n) && links[n]).slice(0, 3).map((n) => links[n]);
}
