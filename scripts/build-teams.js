import fs from 'node:fs';
import { Dex, Teams } from '@pkmn/sim';

fs.mkdirSync('data', { recursive: true });
fs.mkdirSync('docs', { recursive: true });

const pick = (v) => (Array.isArray(v) ? v[0] : v);

function bestAttackingStat(baseStats) {
  return baseStats.atk >= baseStats.spa ? 'atk' : 'spa';
}

function autoNature(baseStats) {
  if (baseStats.spe >= 75) {
    return baseStats.atk >= baseStats.spa ? 'Jolly' : 'Timid';
  }
  return baseStats.atk >= baseStats.spa ? 'Adamant' : 'Modest';
}

function autoEvs(baseStats) {
  const atkStat = bestAttackingStat(baseStats);
  if (baseStats.spe >= 60) {
    return { hp: 4, atk: atkStat === 'atk' ? 252 : 0, def: 0, spa: atkStat === 'spa' ? 252 : 0, spd: 0, spe: 252 };
  }
  return { hp: 252, atk: atkStat === 'atk' ? 252 : 0, def: 4, spa: atkStat === 'spa' ? 252 : 0, spd: 0, spe: 0 };
}

function normalizeEvs(rawEvs, baseStats) {
  if (!rawEvs || typeof rawEvs !== 'object') return autoEvs(baseStats);
  const evs = { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
  let sum = 0;
  for (const k of Object.keys(evs)) {
    const val = Number(rawEvs[k] || 0);
    evs[k] = Math.max(0, Math.min(252, val));
    sum += evs[k];
  }
  return sum > 0 ? evs : autoEvs(baseStats);
}

async function getLearnsetMoves(species) {
  let learnset = null;
  try {
    const data = await Dex.learnsets.get(species.id);
    learnset = data?.learnset || null;
  } catch {
    learnset = Dex.data?.Learnsets?.[species.id]?.learnset || null;
  }
  if (!learnset && species.prevo) {
    const prevo = Dex.species.get(species.prevo);
    if (prevo.exists) return getLearnsetMoves(prevo);
  }
  return learnset ? Object.keys(learnset) : [];
}

async function autoFillMoves(species, currentMoves = []) {
  const moves = [...currentMoves];
  const seen = new Set(moves.map((m) => Dex.moves.get(m).id));
  const pool = await getLearnsetMoves(species);
  const prefCat = species.baseStats.atk >= species.baseStats.spa ? 'Physical' : 'Special';

  const scored = pool
    .map((id) => Dex.moves.get(id))
    .filter((m) => m.exists && !seen.has(m.id) && !m.isZ && !m.isMax && m.category !== 'Status' && m.basePower > 0)
    .map((m) => {
      let score = m.basePower;
      if (species.types.includes(m.type)) score *= 1.5;
      if (m.category === prefCat) score *= 1.3;
      if (m.accuracy !== true && m.accuracy < 80) score *= 0.7;
      if (['explosion', 'selfdestruct', 'mistyexplosion'].includes(m.id)) score *= 0.2;
      return { name: m.name, score };
    })
    .sort((a, b) => b.score - a.score);

  for (const m of scored) {
    if (moves.length >= 4) break;
    moves.push(m.name);
    seen.add(Dex.moves.get(m.name).id);
  }

  if (moves.length === 0) {
    for (const id of pool) {
      const m = Dex.moves.get(id);
      if (m.exists && !m.isZ && !m.isMax) {
        moves.push(m.name);
        if (moves.length >= 4) break;
      }
    }
  }
  if (moves.length === 0) moves.push('Tackle');
  return moves.slice(0, 4);
}

async function fetchJsonSafe(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    console.warn(`Aviso: falha ao baixar ${url} (${err.message})`);
    return {};
  }
}

async function main() {
  console.log('Baixando builds competitivas da Smogon e Random Battles...');
  const [smogonGen9, randbatsGen9] = await Promise.all([
    fetchJsonSafe('https://data.pkmn.cc/sets/gen9.json'),
    fetchJsonSafe('https://data.pkmn.cc/randbats/gen9randombattle.json'),
  ]);

  const priorityTiers = [
    '1v1', 'ubers', 'ag', 'ou',
    'nationaldexag', 'nationaldexubers', 'nationaldex', 'nationaldexuu',
    'uu', 'ru', 'nu', 'pu', 'zu', 'lc', 'nfe',
    ...Object.keys(smogonGen9),
  ];

  // Garante exatamente 1 representante base para cada número #1..#1025
  const byNum = new Map();
  for (const s of Dex.species.all()) {
    if (s.num >= 1 && s.num <= 1025 && !s.forme) {
      if (!byNum.has(s.num)) byNum.set(s.num, s);
    }
  }

  const teams = [];
  for (let num = 1; num <= 1025; num++) {
    const species = byNum.get(num);
    if (!species) continue;

    let chosenSet = null;
    let source = 'Auto';

    // 1) Tenta Smogon StrategyDex
    for (const tier of priorityTiers) {
      const tierMap = smogonGen9[tier];
      if (!tierMap) continue;
      const monSets = tierMap[species.name];
      if (monSets && Object.keys(monSets).length > 0) {
        const setName = Object.keys(monSets)[0];
        const raw = monSets[setName];
        const rawMoves = (raw.moves || [])
          .map((m) => pick(m))
          .filter((m) => m && Dex.moves.get(m).exists);

        const moves = await autoFillMoves(species, rawMoves);
        chosenSet = {
          name: species.name,
          species: species.name,
          item: pick(raw.item) || '',
          ability: pick(raw.ability) || species.abilities[0] || 'No Ability',
          moves,
          nature: pick(raw.nature) || autoNature(species.baseStats),
          evs: normalizeEvs(pick(raw.evs), species.baseStats),
          ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31, ...(raw.ivs || {}) },
          level: 100,
          teraType: pick(raw.teraType) || species.types[0],
        };
        source = `Smogon (${tier.toUpperCase()})`;
        break;
      }
    }

    // 2) Tenta Random Battles
    if (!chosenSet && randbatsGen9[species.name]) {
      const rb = randbatsGen9[species.name];
      const roleObj = rb.roles ? rb.roles[Object.keys(rb.roles)[0]] : rb;
      const rawMoves = (roleObj?.moves || [])
        .map((m) => pick(m))
        .filter((m) => m && Dex.moves.get(m).exists);

      const moves = await autoFillMoves(species, rawMoves);
      chosenSet = {
        name: species.name,
        species: species.name,
        item: pick(roleObj?.items) || '',
        ability: pick(roleObj?.abilities) || species.abilities[0] || 'No Ability',
        moves,
        nature: autoNature(species.baseStats),
        evs: normalizeEvs(roleObj?.evs, species.baseStats),
        ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31, ...(roleObj?.ivs || {}) },
        level: 100,
        teraType: pick(roleObj?.teraTypes) || species.types[0],
      };
      source = 'Randbats Pro';
    }

    // 3) Fallback automático
    if (!chosenSet) {
      const moves = await autoFillMoves(species, []);
      chosenSet = {
        name: species.name,
        species: species.name,
        item: species.evos?.length ? 'Eviolite' : 'Life Orb',
        ability: species.abilities[0] || 'No Ability',
        moves,
        nature: autoNature(species.baseStats),
        evs: autoEvs(species.baseStats),
        ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
        level: 100,
        teraType: species.types[0],
      };
      source = 'Auto Build';
    }

    // Valida empacotamento
    const packed = Teams.pack([chosenSet]);
    teams.push({
      num: species.num,
      id: species.id,
      name: species.name,
      types: species.types,
      baseStats: species.baseStats,
      source,
      set: chosenSet,
      packed,
    });
  }

  fs.writeFileSync('data/teams.json', JSON.stringify(teams));
  console.log(`Sucesso! ${teams.length} builds geradas em data/teams.json.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
