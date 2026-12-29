'use strict';

// Single shared multilingual hazard detector (zero-AI, used across server.js & routes/teammate_b.js).
// Precision guarantees:
// - Excludes standalone generic Tamil "மின்சாரம்" ("electricity") unless paired with wire/fire/shock/pole hazard words.
// - Uses Unicode letter/mark boundaries so Hindi "आग" does not match "आगे"/"आगरा"/"कागज".
// - Guards simple English negations ("no fire", "not sparking").
const ELECTRICAL_EN_RE = /\b(spark|sparks|sparking|live wires?|hanging wires?|snapped wires?|bare wires?|exposed wires?|electrocution|electric shock|short circuit|electric fire|electrical fire|transformer|fallen pole|power line down|current leak)\b/i;
const ELECTRICAL_CONTEXT_RE = /\b(electric|electrical|power|transformer|pole|wire|cable)\b|மின்சாரம்|வித்யுத்|విద్యుత్|ವಿದ್ಯುತ್|വൈദ്യുതി|वीज|વીજળી|ਬਿਜਲੀ|ବିଦ୍ୟୁତ୍/i;
const FIRE_SMOKE_RE = /(\b(fire|smoke|burning)\b|(?<![\p{L}\p{M}])(आग|আগুন|தீ|మంట|ಬೆಂಕಿ|തീ|आग|આગ|ਅੱਗ|ନିଆଁ)(?![\p{L}\p{M}]))/iu;
const ELECTRICAL_INDIC_RE = /((?<![\p{L}\p{M}])(चिंगारी|नंगी तार|बिजली का तार|करंट|খোলা তার|স্পার্ক|மின்சார அதிர்ச்சி|தொங்கும் கம்பி|கம்பி|విద్యుత్ తీగ|ವಿದ್ಯುತ್ ತಂತಿ|വൈദ്യുതി കമ്പി|वीज तार|વીજળી વાયર|ਬਿਜਲੀ ਦੀ ਤਾਰ|ବିଦ୍ୟୁତ୍ ତାର)(?![\p{L}\p{M}])|மின்சாரம்\s+கம்பி|ਬਿਜਲੀ\s+ਦੀ\s+ਤਾਰ|nangi taar|chingari|bijli ka taar)/iu;

const GENERAL_EN_RE = /\b(fire|smoke|burning|open manhole|missing manhole|sinkhole|cave-in|bridge crack|collapsed|collapse|gas leak|gas cylinder leak|ambulance|accident|deep pit|drowning)\b/i;
const GENERAL_INDIC_RE = /((?<![\p{L}\p{M}])(आग|खुला मैनहोल|मैनहोल|गहरा गड्ढा|हादसा|ब्रिज टूट|गैस लीक|আগুন|খোলা ম্যানহোল|গভীর গর্ত|দুর্ঘটনা|தீ|வெளிப்படையான மேன்ஹோல்|குழி|మ్యాన్‌హోల్|ಗುಂಡಿ|മാൻഹോൾ|खड्डा|ખાડો|ਟੋਆ|ଗାତ|ಬೆಂಕಿ|തീ|આગ|ਅੱਗ|ନିଆଁ|మంట)(?![\p{L}\p{M}])|khula manhole|gaddha|hadsa)/iu;

const NEGATED_RE = /\b(no|not|never|zero|without|false)\s+(fire|smoke|spark|sparks|sparking|live wire|gas leak|shock|accident)\b/i;

function detectHazard(text = '') {
  const s = String(text || '').trim();
  if (!s) return null;
  const cleaned = s.replace(NEGATED_RE, ' ');
  const hasFireOrSmoke = FIRE_SMOKE_RE.test(cleaned);
  const isElectrical =
    ELECTRICAL_EN_RE.test(cleaned) ||
    ELECTRICAL_INDIC_RE.test(cleaned) ||
    (hasFireOrSmoke && ELECTRICAL_CONTEXT_RE.test(cleaned));
  const isGeneral = hasFireOrSmoke || GENERAL_EN_RE.test(cleaned) || GENERAL_INDIC_RE.test(cleaned);
  if (!isElectrical && !isGeneral) return null;
  return {
    is_hazard: true,
    is_electrical: isElectrical,
    message: isElectrical
      ? 'Stay away. Call 112 (Emergency) or 1912 (Power Faults) immediately.'
      : 'Stay clear of the hazard. Call 112 (Emergency) immediately.',
    helplines: isElectrical ? ['112', '1912'] : ['112']
  };
}

module.exports = { detectHazard };
