const db = require('./db');

// Placeholder data: replace names, prices and nutrition with Ahaar Chef's real menu.
// SEED_PROFILE=ahaar (default): the thalis and plans shown on the Ahaar Chef website, same order and prices.
// SEED_PROFILE=demo: the Yummy-style placeholder plans (used by npm test).
const ahaar = (process.env.SEED_PROFILE || 'ahaar') !== 'demo';
function seed() {
  if (db.prepare('SELECT COUNT(*) c FROM dishes').get().c === 0) {
    const ins = db.prepare(`INSERT INTO dishes (name,category,price,calories,protein,carbs,fat,jain,no_onion_garlic) VALUES (?,?,?,?,?,?,?,?,?)`);
    const dishes = [
      ['Paneer Butter Masala', 'sabzi', 90, 320, 14, 12, 24, 0, 0],
      ['Mix Veg', 'sabzi', 60, 140, 4, 16, 7, 0, 0],
      ['Aloo Gobi (Jain)', 'sabzi', 60, 150, 3, 20, 6, 1, 1],
      ['Bhindi Masala', 'sabzi', 60, 130, 3, 12, 8, 0, 0],
      ['Dal Tadka', 'dal', 50, 180, 9, 24, 5, 0, 0],
      ['Moong Dal (Jain)', 'dal', 50, 150, 10, 22, 3, 1, 1],
      ['Chapati (each)', 'roti', 10, 80, 3, 15, 1, 1, 1],
      ['Jeera Rice', 'rice', 40, 210, 4, 40, 4, 0, 1],
      ['Steamed Rice', 'rice', 30, 180, 3, 40, 1, 1, 1],
      ['Cucumber Salad', 'salad_soup', 25, 40, 1, 8, 0.5, 1, 1],
      ['Tomato Soup', 'salad_soup', 35, 90, 2, 14, 3, 0, 0],
      ['Sprouts Salad', 'salad_soup', 40, 120, 9, 18, 1, 1, 1],
      ['Gulab Jamun (2 pc)', 'sweet', 40, 250, 3, 38, 10, 0, 1],
      ['Chaas', 'drink', 20, 60, 3, 5, 2, 1, 1],
    ];
    db.transaction(() => dishes.forEach(d => ins.run(...d)))();
  }
  if (db.prepare('SELECT COUNT(*) c FROM plans').get().c === 0) {
    const ins = db.prepare(`INSERT INTO plans (name,contents,kcal_min,kcal_max,price) VALUES (?,?,?,?,?)`);
    (ahaar ? [
      ['Maharaja Thali', '2 Sabzi, Dal, 2 Butter Naan, Veg Pulao, Boondi Raita, Sweet, Kachumber Salad', null, null, 349],
      ['Classic Thali', '3 Phulka, 2 Sabzi, Dal, Jeera Rice, Raita, Sweet', null, null, 229],
      ['Protein Thali', '2 Phulka, Sabzi, Rajma, Sprouted Moong Salad, Jeera Rice', null, null, 259],
      ['Jain Thali', '3 Phulka, Sabzi, Dal, Plain Steamed Rice, Papad, Sweet (no onion, garlic or root vegetables)', null, null, 249],
      ['Light Bite', '2 Phulka, Sabzi, Dal, Jeera Rice, Papad', null, null, 149],
    ] : [
      ['Mini Thali', '1 Sabzi, 3 Chapati', 280, 310, 90],
      ['Light Thali', '1 Sabzi, 1 Dal, 3 Chapati, 1 Salad/Soup', 430, 460, 150],
      ['Big Thali', '1 Sabzi, 1 Dal, 3 Chapati, 1 Rice, 1 Salad/Soup', 520, 560, 170],
      ['Jumbo Thali', '2 Sabzi, 1 Dal, 4 Chapati, 1 Rice, 1 Salad/Soup', 650, 690, 210],
      ['Power Bowl', 'Veggies, protein, healthy fats and rice (650 ml)', 520, 560, 230],
    ]).forEach(p => ins.run(...p));
  }
  if (db.prepare('SELECT COUNT(*) c FROM subscription_options').get().c === 0) {
    const ins = db.prepare(`INSERT INTO subscription_options (meals,label,discount_percent) VALUES (?,?,?)`);
    (ahaar ? [[5, 'Weekly', 0], [10, 'Fortnight', 5], [20, 'Monthly', 10]]
      : [[3, '3 meals', 0], [7, '1 week', 5], [14, '2 weeks', 7], [30, '1 month', 10]]).forEach(o => ins.run(...o));
  }
  if (db.prepare('SELECT COUNT(*) c FROM addons').get().c === 0) { // extras customers can add to a meal (placeholder prices: edit in the admin page)
    const ins = db.prepare('INSERT INTO addons (name,price) VALUES (?,?)');
    [['Extra Phulka', 10], ['Extra Sabzi (small bowl)', 50], ['Extra Dal (small bowl)', 40], ['Jeera Rice (extra)', 40],
      ['Raita', 30], ['Sweet of the day', 40], ['Papad', 10], ['Kachumber Salad', 30]].forEach(a => ins.run(...a));
  }
  if (db.prepare('SELECT COUNT(*) c FROM delivery_zones').get().c === 0) {
    const ins = db.prepare(`INSERT INTO delivery_zones (pincode,area,delivery_charge) VALUES (?,?,?)`);
    [
      ['400053', 'Andheri West', 30], ['400050', 'Bandra West', 30], ['400013', 'Lower Parel', 30],
      ['400020', 'Churchgate', 40], ['400014', 'Dadar East', 30], ['400021', 'Nariman Point', 40],
      ['400056', 'Vile Parle West', 30], ['400054', 'Santacruz East', 30], ['400062', 'Goregaon East', 40],
      ['400001', 'Fort', 40], ['400011', 'Mahalaxmi', 30], ['400070', 'Kurla West', 40],
      ['400071', 'Chembur', 40], ['400018', 'Worli', 30],
    ].forEach(z => ins.run(...z));
  }
}
module.exports = seed;
