import fs from 'node:fs';
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { BattleStreams, RandomPlayerAI, Dex } from '@pkmn/sim';

function typeMultiplier(moveType, targetTypes, targetAbility = '') {
  const ab = targetAbility.toLowerCase();
  if (moveType === 'Ground' && (ab === 'levitate' || ab === 'earth eater')) return 0;
  if (moveType === 'Water' && ['water absorb', 'storm drain', 'dry skin'].includes(ab)) return 0;
  if (moveType === 'Fire' && ['flash fire', 'well-baked body'].includes(ab)) return 0;
  if (moveType === 'Electric' && ['volt absorb', 'lightning rod', 'motor drive'].includes(ab)) return 0;
  if (moveType === 'Grass' && ab === 'sap sipper') return 0;

  let mult = 1;
  for (const t of targetTypes) {
    const dt = Dex.types.get(t)?.damageTaken?.[moveType];
    if (dt === 3) return 0;
    if (dt === 1) mult *= 2;
    else if (dt === 2) mult *= 0.5;
  }
  if (ab === 'wonder guard' && mult <= 1) return 0;
  return mult;
}

class SmartAI extends RandomPlayerAI {
  constructor(playerStream, myInfo, oppInfo) {
    super(playerStream);
    this.myInfo = myInfo;
    this.oppInfo = oppInfo;
    this.turn = 0;
    this.lastRequest = null;
  }

  safeChoose(choice) {
    try {
      this.choose(choice);
    } catch {}
  }

  receiveError(error) {
    if (error.message.startsWith('[Unavailable choice]')) {
      if (this.lastRequest?.active?.[0]) {
        const moves = this.lastRequest.active[0].moves;
        const idx = moves.findIndex((m) => !m.disabled && m.pp !== 0);
        this.safeChoose(`move ${idx >= 0 ? idx + 1 : 1}`);
      }
    }
  }

  receiveRequest(request) {
    this.lastRequest = request;
    if (request.wait) return;
    if (request.teamPreview) {
      this.safeChoose('default');
      return;
    }
    if (request.forceSwitch) {
      this.safeChoose('pass');
      return;
    }
    if (!request.active) return;

    this.turn++;
    const active = request.active[0];
    const sideMon = request.side?.pokemon?.[0];
    const moves = active.moves || [];

    let hpPct = 100;
    if (sideMon?.condition) {
      const m = sideMon.condition.match(/^(\d+)\/(\d+)/);
      if (m) hpPct = (Number(m[1]) / Number(m[2])) * 100;
    }

    let bestSlot = 1;
    let bestScore = -1e9;
    let bestMoveType = null;

    const myStats = sideMon?.stats || this.myInfo.baseStats;
    const oppStats = this.oppInfo.baseStats;
    const healMoves = new Set(['recover', 'roost', 'softboiled', 'slackoff', 'synthesis', 'moonlight', 'morningsun', 'shoreup', 'milkdrink', 'rest']);
    const setupMoves = new Set(['swordsdance', 'nastyplot', 'calmmind', 'dragondance', 'quiverdance', 'shellsmash', 'bulkup', 'tailglow', 'coil', 'shiftgear', 'bellydrum']);
    const statusMoves = new Set(['spore', 'sleeppowder', 'thunderwave', 'willowisp', 'toxic', 'glare', 'nuzzle']);

    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      if (m.disabled || m.pp === 0) continue;

      const moveData = Dex.moves.get(m.id);
      let score = 1;

      if (moveData.category === 'Status') {
        if (healMoves.has(moveData.id) && hpPct < 45) {
          score = 160;
        } else if (setupMoves.has(moveData.id) && this.turn <= 2 && hpPct > 65) {
          score = moveData.id === 'bellydrum' && hpPct < 75 ? -50 : 125;
        } else if (statusMoves.has(moveData.id) && this.turn === 1) {
          score = 110;
        } else if (['protect', 'detect', 'kingsshield', 'banefulbunker', 'spikyshield'].includes(moveData.id)) {
          score = this.turn === 1 && this.myInfo.set?.ability === 'Speed Boost' ? 140 : 5;
        } else {
          score = 2;
        }
      } else {
        let bp = moveData.basePower || 0;
        if (moveData.damage === 'level') bp = 100;
        else if (['superfang', 'ruination', 'naturesmadness'].includes(moveData.id)) bp = 95;
        else if (moveData.id === 'gyroball') bp = 90;
        else if (moveData.id === 'endeavor') bp = hpPct < 30 ? 120 : 10;

        if (moveData.multihit) {
          const hits = Array.isArray(moveData.multihit) ? (moveData.multihit[0] + moveData.multihit[1]) / 2 : moveData.multihit;
          bp *= hits * (this.myInfo.set?.item === 'Loaded Dice' ? 1.1 : 1);
        }

        const eff = typeMultiplier(moveData.type, this.oppInfo.types, this.oppInfo.set?.ability);
        const stab = this.myInfo.types.includes(moveData.type) ? 1.5 : 1;
        const acc = moveData.accuracy === true ? 1 : moveData.accuracy / 100;
        const atk = moveData.category === 'Physical' ? (myStats.atk || 100) : (myStats.spa || 100);
        const def = moveData.category === 'Physical' ? (oppStats.def || 80) : (oppStats.spd || 80);

        score = bp * eff * stab * acc * (atk / Math.max(40, def)) * 1.5;

        if (moveData.priority > 0 && eff > 0) score += 18;
        if (['explosion', 'selfdestruct', 'mistyexplosion'].includes(moveData.id)) {
          score = hpPct < 30 ? score * 1.1 : score * 0.25;
        }
        if (eff === 0) score = -100;
      }

      if (score > bestScore) {
        bestScore = score;
        bestSlot = i + 1;
        bestMoveType = moveData.type;
      }
    }

    let choice = `move ${bestSlot}`;
    if (active.canMegaEvo) choice += ' mega';
    else if (active.canUltraBurst) choice += ' ultra';
    else if (active.canTerastallize && this.turn === 1 && bestMoveType === active.canTerastallize) {
      choice += ' terastallize';
    }

    this.safeChoose(choice);
  }
}

async function runSingleBattle(mon1, mon2) {
  const battleStream = new BattleStreams.BattleStream();
  const streams = BattleStreams.getPlayerStreams(battleStream);
  const p1 = new SmartAI(streams.p1, mon1, mon2);
  const p2 = new SmartAI(streams.p2, mon2, mon1);
  p1.start().catch(() => {});
  p2.start().catch(() => {});

  const battlePromise = (async () => {
    let forcedTie = false;
    for await (const chunk of streams.omniscient) {
      const lines = chunk.split('\n');
      for (const line of lines) {
        if (line.startsWith('|turn|')) {
          const t = Number(line.slice(6));
          if (t >= 60 && !forcedTie) {
            forcedTie = true;
            try { void streams.omniscient.write('>forcetie'); } catch {}
          }
        } else if (line.startsWith('|win|')) {
          return line.slice(5).trim() === 'P1' ? 1 : 2;
        } else if (line === '|tie') {
          return 0;
        }
      }
    }
    return 0;
  })().catch(() => 0);

  const startCmd =
    `>start ${JSON.stringify({ formatid: 'gen9customgame' })}\n` +
    `>player p1 ${JSON.stringify({ name: 'P1', team: mon1.packed })}\n` +
    `>player p2 ${JSON.stringify({ name: 'P2', team: mon2.packed })}`;

  try { void streams.omniscient.write(startCmd); } catch {}

  let timer;
  try {
    const result = await Promise.race([
      battlePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(0), 1500);
      }),
    ]);
    return result;
  } finally {
    clearTimeout(timer);
    try { await battleStream.destroy(); } catch {}
  }
}

if (!isMainThread) {
  (async () => {
    const { teams, pairs, battlesPerPair } = workerData;
    const out = new Uint8Array(pairs.length);
    for (let k = 0; k < pairs.length; k++) {
      const [i, j] = pairs[k];
      let p1Wins = 0;
      let p2Wins = 0;
      for (let b = 0; b < battlesPerPair; b++) {
        const res = await runSingleBattle(teams[i], teams[j]);
        if (res === 1) p1Wins++;
        else if (res === 2) p2Wins++;
      }
      out[k] = p1Wins > p2Wins ? 1 : p2Wins > p1Wins ? 2 : 0;
      if ((k + 1) % 2000 === 0) {
        parentPort.postMessage({ type: 'progress', done: 2000 });
      }
    }
    const rem = pairs.length % 2000;
    if (rem > 0) parentPort.postMessage({ type: 'progress', done: rem });
    parentPort.postMessage({ type: 'done', out });
  })();
} else {
  (async () => {
    const allTeams = JSON.parse(fs.readFileSync('data/teams.json', 'utf8'));
    const maxPokemon = Math.min(allTeams.length, Number(process.env.MAX_POKEMON || allTeams.length));
    const battlesPerPair = Math.max(1, Number(process.env.BATTLES_PER_PAIR || 1));
    const teams = allTeams.slice(0, maxPokemon);
    const N = teams.length;

    const allPairs = [];
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        allPairs.push([i, j]);
      }
    }

    const totalPairs = allPairs.length;
    const numWorkers = totalPairs < 500 ? 1 : Math.min(os.cpus().length, 8);
    console.log(`Iniciando simulacao: ${N} Pokemon | ${totalPairs} confrontos unicos | ${battlesPerPair} luta(s)/par | ${numWorkers} nucleos`);

    const startTime = Date.now();
    const chunkSize = Math.ceil(totalPairs / numWorkers);
    const workerResults = new Array(numWorkers);
    let completed = 0;
    let lastPct = -1;

    await Promise.all(
      Array.from({ length: numWorkers }, (_, wIdx) => {
        const start = wIdx * chunkSize;
        const pairs = allPairs.slice(start, start + chunkSize);
        if (pairs.length === 0) {
          workerResults[wIdx] = new Uint8Array(0);
          return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
          const worker = new Worker(new URL(import.meta.url), {
            workerData: { teams, pairs, battlesPerPair },
          });
          worker.on('message', (msg) => {
            if (msg.type === 'progress') {
              completed += msg.done;
              const pct = Math.floor((completed / totalPairs) * 100);
              if (pct >= lastPct + 5 || pct === 100) {
                lastPct = pct;
                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                console.log(`Progresso: ${pct}% (${completed}/${totalPairs}) - ${elapsed}s`);
              }
            } else if (msg.type === 'done') {
              workerResults[wIdx] = msg.out;
              resolve();
            }
          });
          worker.on('error', reject);
        });
      })
    );

    const matrixChars = new Array(totalPairs);
    const stats = teams.map((t) => ({
      num: t.num,
      name: t.name,
      types: t.types,
      source: t.source,
      set: {
        item: t.set.item,
        ability: t.set.ability,
        nature: t.set.nature,
        teraType: t.set.teraType,
        evs: t.set.evs,
        moves: t.set.moves,
      },
      wins: 0,
      losses: 0,
      ties: 0,
    }));

    let ptr = 0;
    for (let wIdx = 0; wIdx < numWorkers; wIdx++) {
      const arr = workerResults[wIdx];
      for (let k = 0; k < arr.length; k++) {
        const res = arr[k];
        const [i, j] = allPairs[ptr];
        matrixChars[ptr] = String(res);
        if (res === 1) {
          stats[i].wins++;
          stats[j].losses++;
        } else if (res === 2) {
          stats[j].wins++;
          stats[i].losses++;
        } else {
          stats[i].ties++;
          stats[j].ties++;
        }
        ptr++;
      }
    }

    const totalOpponents = N - 1;
    const ranking = stats.map((s, idx) => {
      const kd = s.losses > 0 ? +(s.wins / s.losses).toFixed(2) : s.wins;
      const winrate = +((s.wins / Math.max(1, totalOpponents)) * 100).toFixed(2);
      return { ...s, index: idx, kd, winrate };
    });

    ranking.sort((a, b) => b.kd - a.kd || b.wins - a.wins || a.num - b.num);

    fs.writeFileSync('docs/ranking.json', JSON.stringify(ranking));
    fs.writeFileSync('docs/matchups.txt', matrixChars.join(''));
    fs.writeFileSync(
      'docs/meta.json',
      JSON.stringify({
        totalPokemon: N,
        totalUniqueMatchups: totalPairs,
        battlesPerPair,
        durationSeconds: +((Date.now() - startTime) / 1000).toFixed(1),
        updatedAt: new Date().toISOString(),
      })
    );

    console.log('TOP 10 K/D:');
    ranking.slice(0, 10).forEach((r, i) => {
      console.log(`#${i + 1} ${r.name} | K/D: ${r.kd} | Vitorias: ${r.wins}/${totalOpponents} (${r.winrate}%)`);
    });
  })();
}
      name: t.name,
      types: t.types,
      source: t.source,
      set: {
        item: t.set.item,
        ability: t.set.ability,
        nature: t.set.nature,
        teraType: t.set.teraType,
        evs: t.set.evs,
        moves: t.set.moves,
      },
      wins: 0,
      losses: 0,
      ties: 0,
    }));

    let ptr = 0;
    for (let wIdx = 0; wIdx < numWorkers; wIdx++) {
      const arr = workerResults[wIdx];
      for (let k = 0; k < arr.length; k++) {
        const res = arr[k];
        const [i, j] = allPairs[ptr];
        matrixChars[ptr] = String(res);
        if (res === 1) {
          stats[i].wins++;
          stats[j].losses++;
        } else if (res === 2) {
          stats[j].wins++;
          stats[i].losses++;
        } else {
          stats[i].ties++;
          stats[j].ties++;
        }
        ptr++;
      }
    }

    const totalOpponents = N - 1;
    const ranking = stats.map((s, idx) => {
      const kd = s.losses > 0 ? +(s.wins / s.losses).toFixed(2) : s.wins;
      const winrate = +((s.wins / Math.max(1, totalOpponents)) * 100).toFixed(2);
      return { ...s, index: idx, kd, winrate };
    });

    ranking.sort((a, b) => b.kd - a.kd || b.wins - a.wins || a.num - b.num);

    fs.writeFileSync('docs/ranking.json', JSON.stringify(ranking));
    fs.writeFileSync('docs/matchups.txt', matrixChars.join(''));
    fs.writeFileSync(
      'docs/meta.json',
      JSON.stringify({
        totalPokemon: N,
        totalUniqueMatchups: totalPairs,
        battlesPerPair,
        durationSeconds: +((Date.now() - startTime) / 1000).toFixed(1),
        updatedAt: new Date().toISOString(),
      })
    );

    console.log('TOP 10 K/D:');
    ranking.slice(0, 10).forEach((r, i) => {
      console.log(`#${i + 1} ${r.name} | K/D: ${r.kd} | Vitorias: ${r.wins}/${totalOpponents} (${r.winrate}%)`);
    });
  })();
}
