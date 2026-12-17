/**
 * What each AI message needs from its template. The placeholder ORDER is fixed because the code
 * fills {{1}}, {{2}}… in exactly this order.
 */
const PURPOSES = {
  visit_scheduled: {
    label: 'Visit scheduled (message to lead)',
    legend: ['Lead name', 'Site visitor name', 'Visit date', 'Visit time'],
    buttons: 0, name: 'visit_scheduled_hi',
    body: 'नमस्ते {{1}} जी, आपका साइट विजिट {{3}} को {{4}} के लिए शेड्यूल हो गया है। हमारे साइट विज़िटर {{2}} आपसे मिलेंगे। धन्यवाद!',
    examples: ['राहुल', 'अमित', '21 Aug 2026', '10:30 AM'],
  },
  visit_rescheduled: {
    label: 'Visit rescheduled (message to lead)',
    legend: ['Lead name', 'Site visitor name', 'New date', 'New time'],
    buttons: 0, name: 'visit_rescheduled_hi',
    body: 'नमस्ते {{1}} जी, आपका साइट विजिट अब {{3}} को {{4}} के लिए शेड्यूल किया गया है। हमारे साइट विज़िटर {{2}} आपसे मिलेंगे। धन्यवाद!',
    examples: ['राहुल', 'अमित', '22 Aug 2026', '11:00 AM'],
  },
  visit_ready: {
    label: 'Visit confirmed by visitor — asks the lead Yes/No',
    legend: ['Lead name', 'Site visitor name', 'Visit date', 'Visit time'],
    buttons: 2, buttonTexts: ['हाँ, आऊँगा', 'नहीं आ पाऊँगा'], name: 'visit_ready_hi_v2',
    body: 'नमस्ते {{1}} जी, आपका साइट विजिट {{3}} को {{4}} पर है। हमारे साइट विज़िटर {{2}} आपसे मिलने के लिए तैयार हैं, कृपया आप भी तैयार रहें। क्या आप विजिट के लिए आ रहे हैं?',
    examples: ['राहुल', 'अमित', '21 Aug 2026', '10:30 AM'],
  },
  visit_apology: {
    label: 'Visit cancelled — apology (to lead)',
    legend: ['Lead name', 'Reason (short phrase, written by AI)'],
    buttons: 0, name: 'visit_apology_hi',
    body: 'नमस्ते {{1}} जी, {{2}} के कारण हम तय समय पर आपका साइट विजिट नहीं कर पा रहे हैं। असुविधा के लिए खेद है। हमारी टीम जल्द ही नए शेड्यूल के लिए आपसे संपर्क करेगी।',
    examples: ['राहुल', 'एक आवश्यक परिस्थिति'],
  },
  visit_reminder: {
    label: 'Visit reminder with Yes/No (to site visitor)',
    legend: ['Site visitor name', 'Lead name', 'Visit date', 'Visit time'],
    buttons: 2, buttonTexts: ['हाँ, जाऊँगा', 'नहीं जा पाऊँगा'], name: 'visit_reminder_hi',
    body: 'नमस्ते {{1}} जी, {{2}} के साथ आपका साइट विजिट {{3}} को {{4}} पर है। क्या आप विजिट करेंगे?',
    examples: ['अमित', 'राहुल', '21 Aug 2026', '10:30 AM'],
  },
};

const SYSTEM_PURPOSES = Object.keys(PURPOSES);
const varCount = (body) => {
  const nums = [...String(body).matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
};

module.exports = { PURPOSES, SYSTEM_PURPOSES, varCount };
