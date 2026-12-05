//! 1周を全部集め切るまでのめくり回数の分布をシミュレーションする。
//!
//! - 盤面の正解は、条件を満たす全配置から一様に選ぶ（上流 simulator と同じ）
//! - 備品の1マスを当てると、その備品全体の位置と形が分かる（残りのマスは確実に当たる）
//! - 空振りすると確定オープンが1回分たまる（盤面が変わるまで持ち越し可）
//! - 確定オープン: 1マスも見つけていない備品のマスを開ける（その中から一様に選ぶと仮定）
//! - 方針: 見つけた備品の残りを開ける → 確定オープンがあれば使う → なければ
//!   「まだ見つけていない備品がある確率」が最大のマスを開ける
//!
//! 上流 simulator/src/generator.rs, simulator.rs（MIT, terry_u16）を参考にしている。

mod detail;
mod fast;

use itertools::Itertools;
use rand::prelude::*;
use rand_pcg::Pcg64Mcg;
use rayon::prelude::*;
use wasm_solver::{
    grid::{Coord, Map2d},
    problem::{GameState, Item, ItemGroup, PlacedItem},
    solver::counter::{calc_probabilities, count_placements, sample_one_placement},
};

const CELLS: usize = GameState::HEIGHT * GameState::WIDTH;

struct Sim {
    state: GameState,
    answer: Vec<PlacedItem>,
    answer_map: Map2d<Option<usize>>,
    found: Vec<bool>,
    opens: usize,
}

impl Sim {
    fn new(items: [ItemGroup; 3], rng: &mut impl Rng) -> Self {
        let state = GameState::new(Map2d::new_with(false, GameState::WIDTH, GameState::HEIGHT), items, vec![]);
        let answer = sample_one_placement(&state, rng)
            .expect("no valid placement")
            .iter()
            .map(|p| {
                let mut item = state.remaining_items[p.item_index].item;
                if p.is_rotated {
                    item = item.rotate().unwrap_or(item);
                }
                PlacedItem { item, coord: p.coord }
            })
            .collect_vec();
        let mut answer_map = Map2d::new_with(None, GameState::WIDTH, GameState::HEIGHT);
        for (i, p) in answer.iter().enumerate() {
            for r in p.coord.row..p.coord.row + p.item.height() {
                for c in p.coord.col..p.coord.col + p.item.width() {
                    answer_map[Coord::new(r, c)] = Some(i);
                }
            }
        }
        let found = vec![false; answer.len()];
        Self { state, answer, answer_map, found, opens: 0 }
    }

    fn open(&mut self, c: Coord) -> Option<usize> {
        assert!(!self.state.open_map[c]);
        self.state.open_map[c] = true;
        self.opens += 1;
        let idx = self.answer_map[c];
        if let Some(i) = idx {
            if !self.found[i] {
                self.found[i] = true;
                self.state.remaining_items[self.answer[i].item.item_index()].count -= 1;
                self.state.placed_items.push(self.answer[i]);
            }
        }
        self.state = GameState::new(
            self.state.open_map.clone(),
            self.state.remaining_items,
            self.state.placed_items.clone(),
        );
        idx
    }

    fn cells_of(&self, i: usize) -> Vec<Coord> {
        let p = self.answer[i];
        (p.coord.row..p.coord.row + p.item.height())
            .cartesian_product(p.coord.col..p.coord.col + p.item.width())
            .map(|(r, c)| Coord::new(r, c))
            .collect()
    }
}

/// 確定オープンの使い方
#[derive(Clone, Copy, Debug)]
enum Policy {
    /// 使わない
    Never,
    /// たまったらすぐ使う
    Always,
    /// 最高確率が threshold 未満のときだけ使う。ただし、たまっている数が
    /// 未発見の備品の数以上なら必ず使う（盤面が終わると無駄になるので）
    Below(f64),
}

impl Policy {
    fn label(&self) -> String {
        match self {
            Policy::Never => "使わない".into(),
            Policy::Always => "すぐ使う".into(),
            Policy::Below(t) if *t <= 0.0 => "最後だけ".into(),
            Policy::Below(t) => format!("{:.0}%未満", t * 100.0),
        }
    }
}

/// 自分で開けるマスの選び方
#[derive(Clone, Copy, Debug)]
enum Pick {
    /// 確率が最も高いマス（同率なら無作為）
    Greedy,
    /// 確率が最高から eps 以内のマスのうち、開けた後の候補数（の対数の期待値）が最も小さいマス
    NearInfo(f64),
    /// 確率 + lambda × 情報量（0〜1 に正規化）が最大のマス
    Score(f64),
}

impl Pick {
    fn label(&self) -> String {
        match self {
            Pick::Greedy => "最高確率".into(),
            Pick::NearInfo(e) if *e <= 1e-9 => "同率なら絞込".into(),
            Pick::NearInfo(e) => format!("{:.0}%差以内で絞込", e * 100.0),
            Pick::Score(l) => format!("確率+{l}×情報量"),
        }
    }
}

/// 各マスの「当たる確率」と「開けた後の候補数の対数の期待値」
fn cell_stats(state: &GameState) -> (Vec<f64>, Vec<f64>, f64) {
    let (total, tl) = detail::count_top_left(state).expect("no valid placement");
    let mut occ = vec![0f64; CELLS];
    let mut nlogn = vec![0f64; CELLS];
    for (t, by_rot) in tl.iter().enumerate() {
        for (rot, counts) in by_rot.iter().enumerate() {
            let base = state.remaining_items[t].item;
            let item = if rot == 1 { base.rotate().unwrap_or(base) } else { base };
            for r in 0..GameState::HEIGHT {
                for c in 0..GameState::WIDTH {
                    let n = counts[Coord::new(r, c)] as f64;
                    if n == 0.0 {
                        continue;
                    }
                    for rr in r..r + item.height() {
                        for cc in c..c + item.width() {
                            let i = rr * GameState::WIDTH + cc;
                            occ[i] += n;
                            nlogn[i] += n * n.ln();
                        }
                    }
                }
            }
        }
    }
    let total = total as f64;
    let p = occ.iter().map(|o| o / total).collect();
    let e = (0..CELLS)
        .map(|i| {
            let miss = total - occ[i];
            let m = if miss > 0.5 { miss * miss.ln() } else { 0.0 };
            (nlogn[i] + m) / total
        })
        .collect();
    (p, e, total.ln())
}

struct Outcome {
    opens: usize,
    misses: usize,
    guaranteed: usize,
}

fn play(items: [ItemGroup; 3], policy: Policy, rng: &mut impl Rng) -> Outcome {
    play_with(items, policy, Pick::Greedy, rng)
}

fn play_with(items: [ItemGroup; 3], policy: Policy, pick: Pick, rng: &mut impl Rng) -> Outcome {
    let mut s = Sim::new(items, rng);
    let mut charges = 0;
    let (misses, guaranteed) = run_pick(&mut s, &mut charges, policy, pick, rng, None, &mut |_, _, _, _| {});
    Outcome { opens: s.opens, misses, guaranteed }
}

/// 盤面が終わるまで進める。forced が Some なら、最初の「方針で迷う場面」
/// （確定オープンがあり、方針 Below(0) なら自分で開ける場面）で、その選択（true=確定を使う）を強制する。
/// on_decide はその場面ごとに (盤面, たまっている数, 未発見の数, 最高確率) で呼ばれる。
fn run(
    s: &mut Sim,
    charges: &mut usize,
    policy: Policy,
    rng: &mut impl Rng,
    forced: Option<bool>,
    on_decide: &mut dyn FnMut(&Sim, usize, usize, f64),
) -> (usize, usize) {
    run_pick(s, charges, policy, Pick::Greedy, rng, forced, on_decide)
}

fn run_pick(
    s: &mut Sim,
    charges: &mut usize,
    policy: Policy,
    pick: Pick,
    rng: &mut impl Rng,
    mut forced: Option<bool>,
    on_decide: &mut dyn FnMut(&Sim, usize, usize, f64),
) -> (usize, usize) {
    let mut misses = 0;
    let mut guaranteed = 0;
    loop {
        // 見つけた備品の残りのマス（確実に当たる）
        let known: Vec<Coord> = (0..s.answer.len())
            .filter(|&i| s.found[i])
            .flat_map(|i| s.cells_of(i))
            .filter(|&c| !s.state.open_map[c])
            .collect();
        if !known.is_empty() {
            for c in known {
                s.open(c);
            }
            continue;
        }
        let undiscovered: Vec<usize> = (0..s.answer.len()).filter(|&i| !s.found[i]).collect();
        if undiscovered.is_empty() {
            break;
        }
        let (total, counts) = count_placements(&s.state).expect("no valid placement");
        let probs = calc_probabilities(&s.state, 0b111, total, &counts);
        let max_p = (0..CELLS)
            .map(|i| Coord::new(i / GameState::WIDTH, i % GameState::WIDTH))
            .filter(|&c| !s.state.open_map[c])
            .map(|c| probs[c])
            .fold(0.0, f64::max);
        let dilemma = *charges > 0 && *charges < undiscovered.len() && max_p < 1.0 - 1e-9;
        if dilemma {
            on_decide(s, *charges, undiscovered.len(), max_p);
        }
        let use_now = match (dilemma, forced.take_if_some(dilemma)) {
            (true, Some(f)) => f,
            _ => {
                *charges > 0
                    && match policy {
                        Policy::Never => false,
                        Policy::Always => true,
                        Policy::Below(t) => *charges >= undiscovered.len() || max_p < t,
                    }
            }
        };
        if use_now {
            *charges -= 1;
            guaranteed += 1;
            let cand: Vec<Coord> = undiscovered.iter().flat_map(|&i| s.cells_of(i)).collect();
            let c = *cand.choose(rng).unwrap();
            s.open(c);
            continue;
        }
        let c = if let Pick::Greedy = pick {
            let mut best = -1.0;
            let mut best_pos = vec![];
            for r in 0..GameState::HEIGHT {
                for c in 0..GameState::WIDTH {
                    let co = Coord::new(r, c);
                    if s.state.open_map[co] {
                        continue;
                    }
                    let p = probs[co];
                    if p > best + 1e-12 {
                        best = p;
                        best_pos.clear();
                        best_pos.push(co);
                    } else if (p - best).abs() <= 1e-12 {
                        best_pos.push(co);
                    }
                }
            }
            *best_pos.choose(rng).unwrap()
        } else {
            let (p, e, log_total) = cell_stats(&s.state);
            let closed: Vec<usize> = (0..CELLS)
                .filter(|&i| !s.state.open_map[Coord::new(i / GameState::WIDTH, i % GameState::WIDTH)])
                .collect();
            let maxp = closed.iter().map(|&i| p[i]).fold(0.0, f64::max);
            // 小さいほど良い評価値
            let key = |i: usize| -> f64 {
                match pick {
                    Pick::NearInfo(eps) => {
                        if p[i] >= maxp - eps - 1e-12 {
                            e[i]
                        } else {
                            f64::INFINITY
                        }
                    }
                    Pick::Score(l) => {
                        let ig = if log_total > 0.0 { (log_total - e[i]) / log_total } else { 0.0 };
                        -(p[i] + l * ig)
                    }
                    Pick::Greedy => unreachable!(),
                }
            };
            let best = closed.iter().map(|&i| key(i)).fold(f64::INFINITY, f64::min);
            let cand: Vec<usize> = closed.iter().copied().filter(|&i| key(i) <= best + 1e-9).collect();
            let i = *cand.choose(rng).unwrap();
            Coord::new(i / GameState::WIDTH, i % GameState::WIDTH)
        };
        if s.open(c).is_none() {
            misses += 1;
            *charges += 1;
        }
    }
    (misses, guaranteed)
}

trait TakeIfSome<T> {
    fn take_if_some(&mut self, cond: bool) -> Option<T>;
}
impl<T> TakeIfSome<T> for Option<T> {
    fn take_if_some(&mut self, cond: bool) -> Option<T> {
        if cond {
            self.take()
        } else {
            None
        }
    }
}

impl Sim {
    /// 今わかっていること（state）と矛盾しない正解をひとつ引いて、そこから続きを遊べる盤面を作る
    fn resample(&self, rng: &mut impl Rng) -> Sim {
        let mut answer = self.state.placed_items.clone();
        let known = answer.len();
        for p in sample_one_placement(&self.state, rng).expect("no valid placement") {
            let mut item = self.state.remaining_items[p.item_index].item;
            if p.is_rotated {
                item = item.rotate().unwrap_or(item);
            }
            answer.push(PlacedItem { item, coord: p.coord });
        }
        let mut answer_map = Map2d::new_with(None, GameState::WIDTH, GameState::HEIGHT);
        for (i, p) in answer.iter().enumerate() {
            for r in p.coord.row..p.coord.row + p.item.height() {
                for c in p.coord.col..p.coord.col + p.item.width() {
                    answer_map[Coord::new(r, c)] = Some(i);
                }
            }
        }
        let found = (0..answer.len()).map(|i| i < known).collect();
        Sim { state: self.state.clone(), answer, answer_map, found, opens: 0 }
    }
}

/// 迷う場面ごとに「今使う」と「取っておく（最後だけ方針）」をロールアウトで比べる
fn rollout_study(name: &str, items: [ItemGroup; 3], games: usize, rollouts: usize, seed0: u64) {
    let base = Policy::Below(0.0);
    let done = std::sync::atomic::AtomicUsize::new(0);
    (0..games).into_par_iter().for_each(|g| {
        let rows = {
            let mut rng = Pcg64Mcg::seed_from_u64(seed0 + g as u64);
            let mut s = Sim::new(items, &mut rng);
            let mut charges = 0;
            let mut points: Vec<(Sim, usize, usize, f64, usize)> = vec![];
            run(&mut s, &mut charges, base, &mut rng, None, &mut |st, ch, und, mp| {
                points.push((
                    Sim {
                        state: st.state.clone(),
                        answer: st.answer.clone(),
                        answer_map: st.answer_map.clone(),
                        found: st.found.clone(),
                        opens: st.opens,
                    },
                    ch,
                    und,
                    mp,
                    st.opens,
                ));
            });
            points
                .into_iter()
                .map(|(st, ch, und, mp, opened)| {
                    let mut diffs = vec![];
                    for r in 0..rollouts {
                        // 同じ正解・同じ乱数で両方を試す
                        let rseed = rng.gen::<u64>() ^ r as u64;
                        let mut r1 = Pcg64Mcg::seed_from_u64(rseed);
                        let hidden = st.resample(&mut r1);
                        let mut a = hidden.clone_sim();
                        let mut b = hidden.clone_sim();
                        let mut ca = ch;
                        let mut cb = ch;
                        let mut ra = Pcg64Mcg::seed_from_u64(rseed.wrapping_add(1));
                        let mut rb = Pcg64Mcg::seed_from_u64(rseed.wrapping_add(1));
                        run(&mut a, &mut ca, base, &mut ra, Some(true), &mut |_, _, _, _| {});
                        run(&mut b, &mut cb, base, &mut rb, Some(false), &mut |_, _, _, _| {});
                        // 正なら「今使う」方がめくり回数が少ない
                        diffs.push(b.opens as f64 - a.opens as f64);
                    }
                    let m = diffs.iter().sum::<f64>() / rollouts as f64;
                    let sd = (diffs.iter().map(|d| (d - m).powi(2)).sum::<f64>() / (rollouts as f64 - 1.0)).sqrt();
                    let types: Vec<usize> = st.state.remaining_items.iter().map(|g| g.count).collect();
                    vec![
                        name.to_string(),
                        g.to_string(),
                        opened.to_string(),
                        ch.to_string(),
                        und.to_string(),
                        format!("{:?}", types).replace(", ", "/"),
                        format!("{:.3}", mp),
                        format!("{:.3}", m),
                        format!("{:.3}", sd / (rollouts as f64).sqrt()),
                    ]
                })
                .collect::<Vec<_>>()
        };
        // 1周終わるごとに書き出す（途中経過を見られるように）
        let out = rows.iter().map(|r| r.join(",")).join("\n");
        let k = done.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        if out.is_empty() {
            eprintln!("{name}: {k}/{games}");
        } else {
            println!("{out}");
            eprintln!("{name}: {k}/{games}");
        }
    });
}

impl Sim {
    fn clone_sim(&self) -> Sim {
        Sim {
            state: self.state.clone(),
            answer: self.answer.clone(),
            answer_map: self.answer_map.clone(),
            found: self.found.clone(),
            opens: self.opens,
        }
    }
}

/// (高さ, 幅, 個数) ×3。上流プリセットの備品1,2,3
fn boards() -> Vec<(&'static str, [(usize, usize, usize); 3])> {
    vec![
        ("1,5,9周目", [(1, 3, 4), (4, 1, 3), (2, 3, 1)]),
        ("2,6,10周目", [(2, 1, 3), (2, 2, 4), (2, 4, 1)]),
        ("3,7,11周目", [(1, 3, 3), (2, 2, 3), (3, 3, 1)]),
        ("4,8,12周目", [(1, 3, 2), (2, 2, 3), (2, 3, 2)]),
        ("13周目以降", [(1, 3, 2), (4, 1, 2), (2, 4, 2)]),
    ]
}

fn pct(sorted: &[usize], q: f64) -> usize {
    sorted[((sorted.len() as f64 * q).ceil() as usize).saturating_sub(1).min(sorted.len() - 1)]
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let n: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(1000);
    let mode = args.get(2).map(|s| s.as_str()).unwrap_or("");
    if mode == "bench" {
        for (name, spec) in boards() {
            let items = [0, 1, 2].map(|i| ItemGroup::new(Item::new(spec[i].0, spec[i].1, i), spec[i].2));
            let st = GameState::new(Map2d::new_with(false, GameState::WIDTH, GameState::HEIGHT), items, vec![]);
            let k = 5;
            let t = std::time::Instant::now();
            for _ in 0..k {
                std::hint::black_box(count_placements(&st).unwrap());
            }
            let a = t.elapsed().as_secs_f64() * 1000.0 / k as f64;
            let t = std::time::Instant::now();
            for _ in 0..k {
                std::hint::black_box(fast::count_top_left(&st).unwrap());
            }
            let b = t.elapsed().as_secs_f64() * 1000.0 / k as f64;
            let (t1, _) = count_placements(&st).unwrap();
            let (t2, _) = fast::count_top_left(&st).unwrap();
            assert_eq!(t1, t2);
            println!("{name:<12} 上流 {a:7.1} ms | FxHash {b:7.1} ms | 状態数 {}", fast::state_count(&st));
        }
        return;
    }
    if mode == "pick" {
        // 使い方: sim <games> pick <board index...>
        let which: Vec<usize> = args[3..].iter().filter_map(|s| s.parse().ok()).collect();
        let picks = [
            Pick::Greedy,
            Pick::NearInfo(0.0),
            Pick::NearInfo(0.05),
            Pick::Score(0.2),
            Pick::Score(0.5),
            Pick::Score(1.0),
        ];
        println!("games per case: {n}（確定オープンは「最後だけ」、同じ盤面で比較）");
        for (bi, (name, spec)) in boards().into_iter().enumerate() {
            if !which.is_empty() && !which.contains(&bi) {
                continue;
            }
            let items = [0, 1, 2].map(|i| ItemGroup::new(Item::new(spec[i].0, spec[i].1, i), spec[i].2));
            let run_all = |pick: Pick| -> Vec<usize> {
                (0..n)
                    .into_par_iter()
                    .map(|g| {
                        let mut rng = Pcg64Mcg::seed_from_u64((bi * 1_000_000 + g) as u64);
                        play_with(items, Policy::Below(0.0), pick, &mut rng).opens
                    })
                    .collect()
            };
            let base = run_all(Pick::Greedy);
            for pick in picks {
                let res = if let Pick::Greedy = pick { base.clone() } else { run_all(pick) };
                let d: Vec<f64> = res.iter().zip(&base).map(|(a, b)| *a as f64 - *b as f64).collect();
                let dm = d.iter().sum::<f64>() / n as f64;
                let sd = (d.iter().map(|x| (x - dm).powi(2)).sum::<f64>() / (n as f64 - 1.0)).sqrt();
                let mean = res.iter().sum::<usize>() as f64 / n as f64;
                let better = d.iter().filter(|&&x| x < 0.0).count() as f64 / n as f64;
                let worse = d.iter().filter(|&&x| x > 0.0).count() as f64 / n as f64;
                println!(
                    "{name:<12} | {:<16} | 平均 {mean:.3} | 対最高確率 {dm:+.3} (±{:.3}) | 少ない {:.1}% / 多い {:.1}%",
                    pick.label(),
                    sd / (n as f64).sqrt(),
                    better * 100.0,
                    worse * 100.0
                );
            }
        }
        return;
    }
    if mode == "rollout" {
        // 使い方: sim <games> rollout <rollouts> <board index...>
        let rollouts: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(100);
        let which: Vec<usize> = args[4..].iter().filter_map(|s| s.parse().ok()).collect();
        println!("board,game,opened,charges,undiscovered,remaining_by_type,max_p,use_now_gain,se");
        for (bi, (name, spec)) in boards().into_iter().enumerate() {
            if !which.is_empty() && !which.contains(&bi) {
                continue;
            }
            let items = [0, 1, 2].map(|i| ItemGroup::new(Item::new(spec[i].0, spec[i].1, i), spec[i].2));
            rollout_study(name, items, n, rollouts, 77_000_000 + bi as u64 * 100_000);
        }
        return;
    }
    let compare = mode == "compare";
    let policies: Vec<Policy> = if mode == "pair" {
        vec![Policy::Always, Policy::Below(0.0)]
    } else if compare {
        vec![
            Policy::Never,
            Policy::Always,
            Policy::Below(0.0),
            Policy::Below(0.6),
            Policy::Below(0.7),
            Policy::Below(0.8),
            Policy::Below(0.9),
        ]
    } else {
        vec![Policy::Never, Policy::Always]
    };
    println!("games per case: {n}（方針どうしは同じ盤面で比較）");
    println!("board         | 確定方針  | 平均めくり | 対すぐ使う(±標準誤差) | 中央 | 90% | 99% | 最大 | 平均空振り | 平均確定使用 | 分布(30..45)");
    for (bi, (name, spec)) in boards().into_iter().enumerate() {
        let items = [0, 1, 2].map(|i| ItemGroup::new(Item::new(spec[i].0, spec[i].1, i), spec[i].2));
        let run = |policy: Policy| -> Vec<Outcome> {
            (0..n)
                .into_par_iter()
                .map(|g| {
                    // 同じ g なら同じ盤面になるよう種を固定（方針の差だけを比べる）
                    let mut rng = Pcg64Mcg::seed_from_u64((bi * 1_000_000 + g) as u64);
                    play(items, policy, &mut rng)
                })
                .collect()
        };
        let base = run(Policy::Always);
        for policy in &policies {
            let res = if matches!(policy, Policy::Always) { None } else { Some(run(*policy)) };
            let res = res.as_ref().unwrap_or(&base);
            let mut opens = res.iter().map(|o| o.opens).collect_vec();
            let diffs = res.iter().zip(&base).map(|(a, b)| a.opens as f64 - b.opens as f64).collect_vec();
            let dm = diffs.iter().sum::<f64>() / n as f64;
            let better = diffs.iter().filter(|&&d| d < 0.0).count();
            let worse = diffs.iter().filter(|&&d| d > 0.0).count();
            let dsd = (diffs.iter().map(|d| (d - dm).powi(2)).sum::<f64>() / (n as f64 - 1.0)).sqrt();
            opens.sort_unstable();
            let mean = opens.iter().sum::<usize>() as f64 / n as f64;
            let miss = res.iter().map(|o| o.misses).sum::<usize>() as f64 / n as f64;
            let g = res.iter().map(|o| o.guaranteed).sum::<usize>() as f64 / n as f64;
            let mut hist = [0usize; CELLS + 1];
            for &o in &opens {
                hist[o] += 1;
            }
            let dist = (30..=45).map(|k| format!("{:.3}", hist[k] as f64 / n as f64)).join(",");
            if !matches!(policy, Policy::Always) {
                println!(
                    "  すぐ使うと比べて 少ない {:.1}% / 同じ {:.1}% / 多い {:.1}%",
                    better as f64 * 100.0 / n as f64,
                    (n - better - worse) as f64 * 100.0 / n as f64,
                    worse as f64 * 100.0 / n as f64
                );
            }
            println!(
                "{name:<13} | {:<8} | {mean:>9.2} | {:>+6.2} (±{:.2}) | {:>4} | {:>3} | {:>3} | {:>4} | {miss:>9.2} | {g:>11.2} | {dist}",
                policy.label(),
                dm,
                dsd / (n as f64).sqrt(),
                pct(&opens, 0.5),
                pct(&opens, 0.9),
                pct(&opens, 0.99),
                opens.last().unwrap(),
            );
        }
    }
}
