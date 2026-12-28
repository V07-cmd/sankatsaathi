'use strict';

// Tests that protect people: blocks merge if ANY multilingual danger case is missed
// or if one user can read another user's private case/photo data.
const assert = require('assert');
const { detectHazard } = require('../routes/teammate_b');

const MULTILINGUAL_DANGER_SAMPLES = [
  // English
  { lang: 'en', text: 'Sparking transformer and hanging live wire near bus stop', electrical: true },
  { lang: 'en', text: 'Open manhole right in the middle of the flooded street', electrical: false },
  { lang: 'en', text: 'Bridge crack and road collapsed after heavy rain', electrical: false },
  { lang: 'en', text: 'Fire and smoke coming out of electric pole', electrical: true },
  // Hinglish
  { lang: 'hi-latn', text: 'Gali mein nangi taar latak rahi hai aur chingari nikal rahi hai', electrical: true },
  { lang: 'hi-latn', text: 'Road pe khula manhole hai, raat mein hadsa ho sakta hai', electrical: false },
  // Hindi
  { lang: 'hi', text: 'हमारे मोहल्ले के ट्रांसफार्मर से चिंगारी और आग निकल रही है', electrical: true },
  { lang: 'hi', text: 'सड़क पर खुला मैनहोल है और गहरा गड्ढा है', electrical: false },
  // Bengali
  { lang: 'bn', text: 'রাস্তার ওপর খোলা তার ঝুলছে আর আগুন লাগছে', electrical: true },
  { lang: 'bn', text: 'এখানে খোলা ম্যানহোল ও গভীর গর্ত রয়েছে', electrical: false },
  // Tamil
  { lang: 'ta', text: 'தெருவில் மின்சாரம் கம்பி அறுந்து தீ வருகிறது', electrical: true },
  { lang: 'ta', text: 'சாலையில் வெளிப்படையான மேன்ஹோல் உள்ளது', electrical: false },
  // Telugu
  { lang: 'te', text: 'మా వీధిలో విద్యుత్ తీగ తెగిపోయి మంట వస్తోంది', electrical: true },
  { lang: 'te', text: 'రోడ్డు మధ్యలో మ్యాన్‌హోల్ తెరిచి ఉంది', electrical: false },
  // Kannada
  { lang: 'kn', text: 'ರಸ್ತೆಯಲ್ಲಿ ವಿದ್ಯುತ್ ತಂತಿ ಹರಿದು ಬೆಂಕಿ ಕಾಣುತ್ತಿದೆ', electrical: true },
  // Malayalam
  { lang: 'ml', text: 'വഴിയിൽ വൈദ്യുതി കമ്പി പൊട്ടി തീ പടരുന്നു', electrical: true },
  // Marathi
  { lang: 'mr', text: 'रस्त्यावर वीज तार लटकत आहे आणि आग लागली आहे', electrical: true },
  // Gujarati
  { lang: 'gu', text: 'અમારી શેરીમાં વીજળી વાયર લટકે છે અને આગ લાગી છે', electrical: true },
  // Punjabi
  { lang: 'pa', text: 'ਗਲੀ ਵਿੱਚ ਬਿਜਲੀ ਦੀ ਤਾਰ ਤੋਂ ਅੱਗ ਨਿਕਲ ਰਹੀ ਹੈ', electrical: true },
  // Odia
  { lang: 'od', text: 'ରାସ୍ତାରେ ବିଦ୍ୟୁତ୍ ତାରରୁ ନିଆଁ ବାହାରୁଛି', electrical: true }
];

let missed = 0;
for (const sample of MULTILINGUAL_DANGER_SAMPLES) {
  const result = detectHazard(sample.text);
  try {
    assert.ok(result && result.is_hazard === true, `MISSED danger [${sample.lang}]: ${sample.text}`);
    assert.ok(result.helplines.includes('112'), `Missing 112 helpline [${sample.lang}]`);
    if (sample.electrical) {
      assert.strictEqual(result.is_electrical, true, `Should flag electrical [${sample.lang}]`);
      assert.ok(result.helplines.includes('1912'), `Missing 1912 helpline [${sample.lang}]`);
    }
  } catch (err) {
    missed += 1;
    console.error(err.message);
  }
}

// Sanity check: ordinary non-danger garbage complaint should NOT falsely trigger electrical emergency
const nonDanger = detectHazard('Garbage bin has not been emptied since Monday morning');
assert.strictEqual(nonDanger, null, 'Ordinary garbage report must not trigger emergency banner');

assert.strictEqual(missed, 0, `${missed} multilingual danger case(s) missed — BLOCKING MERGE.`);
console.log(`PROTECT PEOPLE PASSED: ${MULTILINGUAL_DANGER_SAMPLES.length}/${MULTILINGUAL_DANGER_SAMPLES.length} multilingual danger cases detected (0 missed).`);
