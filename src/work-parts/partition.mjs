// Cuts a large graph of "who needs whom" into parts of a limited size. Nothing here knows what a node is: nodes are
// numbers 0..n-1, and a link a -> b means "a needs b". Taken from Greenswarm (engines/lib/parts/partition.mjs), where it
// plans jobs of up to 500,000 objects (flujo-app/FACTORY#31).
//   1. Nodes that need each other (strongly connected components, Tarjan) stay together, as long as they fit into one part.
//   2. Nodes used from very many places ("shared nodes") are no reason to put their users together: they go into
//      foundation parts of their own, which come first.
//   3. The rest is grouped by size-constrained label propagation (Meyerhenke, Sanders, Schulz 2014): every node joins the
//      group most of its neighbours are in, as long as that group has room. Linear in the number of links.
//   4. What is left in small groups is packed by neighbourhood key (for example a folder), so parts stay about full.
// The result is a list of parts with an order in waves: a part only waits for parts of earlier waves. Parts that need each
// other in a circle land in the same wave and can run side by side. All arrays are typed: 500,000 nodes with millions of
// links fit into a few hundred megabytes.

/** { off, adj } (compressed rows) of a list of Int32Arrays or arrays: lists[a] holds every b that a needs. */
export function csrOf(lists) {
  const n = lists.length;
  const off = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + lists[i].length;
  const adj = new Int32Array(off[n]);
  for (let i = 0; i < n; i++) adj.set(lists[i], off[i]);
  return { off, adj };
}

/** The same graph with every link turned around. */
export function reversed({ off, adj }) {
  const n = off.length - 1;
  const roff = new Int32Array(n + 1);
  for (let k = 0; k < adj.length; k++) roff[adj[k] + 1]++;
  for (let i = 0; i < n; i++) roff[i + 1] += roff[i];
  const fill = roff.slice(0, n);
  const radj = new Int32Array(adj.length);
  for (let i = 0; i < n; i++) for (let k = off[i]; k < off[i + 1]; k++) radj[fill[adj[k]]++] = i;
  return { off: roff, adj: radj };
}

/** Strongly connected components (Tarjan, without recursion). A component is numbered after everything it reaches. */
export function components({ off, adj }) {
  const n = off.length - 1;
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const comp = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const callStack = new Int32Array(n);
  const edge = new Int32Array(n);
  let sp = 0;
  let next = 0;
  let count = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    let cp = 0;
    callStack[cp++] = root;
    index[root] = low[root] = next++;
    stack[sp++] = root;
    edge[root] = off[root];
    while (cp) {
      const v = callStack[cp - 1];
      if (edge[v] < off[v + 1]) {
        const w = adj[edge[v]++];
        if (index[w] === -1) {
          index[w] = low[w] = next++;
          stack[sp++] = w;
          edge[w] = off[w];
          callStack[cp++] = w;
        } else if (comp[w] === -1 && index[w] < low[v]) low[v] = index[w];
        continue;
      }
      cp--;
      if (cp && low[v] < low[callStack[cp - 1]]) low[callStack[cp - 1]] = low[v];
      if (low[v] === index[v]) {
        for (;;) {
          const w = stack[--sp];
          comp[w] = count;
          if (w === v) break;
        }
        count++;
      }
    }
  }
  return { comp, count };
}

/**
 * The parts of a graph.
 *   graph: { off, adj }; size: weight per node (for example bytes; default 0); key: text per node that keeps neighbours
 *   together in the last packing step (default: none)
 *   maxObjects, maxBytes: the size of one part (nodes, and summed size)
 *   hubUsers: from how many users a node counts as a shared node (default: a quarter of a part, at least 20)
 * Returns { partOf: Int32Array, count, foundation: Uint8Array per part, stats }.
 */
export function partition(graph, { size, key, maxObjects = 400, maxBytes = Infinity, hubUsers = Math.max(20, Math.floor(maxObjects / 4)), rounds = 8, progress = () => {} } = {}) {
  const n = graph.off.length - 1;
  size ??= new Float64Array(n);
  key ??= new Array(n).fill('');
  if (size.length !== n || key.length !== n) throw new TypeError('size and key need one entry per node.');
  if (!(maxObjects >= 1) || !(maxBytes > 0)) throw new TypeError('maxObjects is at least 1 and maxBytes more than 0.');
  const { comp, count: compCount } = components(graph);
  const compObjects = new Int32Array(compCount);
  const compBytes = new Float64Array(compCount);
  for (let i = 0; i < n; i++) {
    compObjects[comp[i]]++;
    compBytes[comp[i]] += size[i];
  }
  let circles = 0;
  let largest = 0;
  let split = 0;
  for (let c = 0; c < compCount; c++) {
    if (compObjects[c] > 1) circles++;
    if (compObjects[c] > largest) largest = compObjects[c];
    if (compObjects[c] > maxObjects || compBytes[c] > maxBytes) split += compObjects[c];
  }
  progress(`${compCount} groups of nodes that need each other, the largest with ${largest} nodes`);

  // a group that fits stays one node; a group too large to fit falls apart into its nodes
  const nodeOf = new Int32Array(n);
  const compNode = new Int32Array(compCount).fill(-1);
  let nodes = 0;
  for (let i = 0; i < n; i++) {
    const c = comp[i];
    if (compObjects[c] > maxObjects || compBytes[c] > maxBytes) nodeOf[i] = nodes++;
    else {
      if (compNode[c] === -1) compNode[c] = nodes++;
      nodeOf[i] = compNode[c];
    }
  }
  const nObjects = new Int32Array(nodes);
  const nBytes = new Float64Array(nodes);
  const nKey = new Array(nodes);
  for (let i = 0; i < n; i++) {
    nObjects[nodeOf[i]]++;
    nBytes[nodeOf[i]] += size[i];
    if (nKey[nodeOf[i]] === undefined || key[i] < nKey[nodeOf[i]]) nKey[nodeOf[i]] = key[i];
  }

  // who is a shared node: used by many other nodes (each user counted once per link: this errs on the side of too many)
  const users = new Int32Array(nodes);
  for (let i = 0; i < n; i++) for (let k = graph.off[i]; k < graph.off[i + 1]; k++) if (nodeOf[graph.adj[k]] !== nodeOf[i]) users[nodeOf[graph.adj[k]]]++;
  const hub = new Uint8Array(nodes);
  let hubs = 0;
  for (let v = 0; v < nodes; v++) if (users[v] >= hubUsers) {
    hub[v] = 1;
    hubs++;
  }

  // links between nodes, both ways, without the shared nodes
  const deg = new Int32Array(nodes + 1);
  const each = (fn) => {
    for (let i = 0; i < n; i++) {
      const a = nodeOf[i];
      if (hub[a]) continue;
      for (let k = graph.off[i]; k < graph.off[i + 1]; k++) {
        const b = nodeOf[graph.adj[k]];
        if (a !== b && !hub[b]) fn(a, b);
      }
    }
  };
  each((a, b) => {
    deg[a + 1]++;
    deg[b + 1]++;
  });
  for (let v = 0; v < nodes; v++) deg[v + 1] += deg[v];
  const fill = deg.slice(0, nodes);
  const adj = new Int32Array(deg[nodes]);
  each((a, b) => {
    adj[fill[a]++] = b;
    adj[fill[b]++] = a;
  });

  // label propagation with a size limit: the node with the fewest links first, ties by the smallest label (the same result every time)
  const label = new Int32Array(nodes);
  const lObjects = new Int32Array(nodes);
  const lBytes = new Float64Array(nodes);
  for (let v = 0; v < nodes; v++) {
    label[v] = v;
    lObjects[v] = nObjects[v];
    lBytes[v] = nBytes[v];
  }
  const order = Int32Array.from({ length: nodes }, (_, i) => i).sort((a, b) => (deg[a + 1] - deg[a]) - (deg[b + 1] - deg[b]) || a - b);
  const seen = new Int32Array(nodes).fill(-1);
  const weight = new Int32Array(nodes);
  for (let round = 0; round < rounds; round++) {
    let moved = 0;
    for (let o = 0; o < nodes; o++) {
      const v = order[o];
      if (hub[v] || deg[v + 1] === deg[v]) continue;
      const touched = [];
      const stamp = round * nodes + o;
      for (let k = deg[v]; k < deg[v + 1]; k++) {
        const l = label[adj[k]];
        if (seen[l] !== stamp) {
          seen[l] = stamp;
          weight[l] = 0;
          touched.push(l);
        }
        weight[l]++;
      }
      const own = label[v];
      let best = own;
      let bestWeight = seen[own] === stamp ? weight[own] : 0;
      for (const l of touched) {
        if (l === own) continue;
        if (lObjects[l] + nObjects[v] > maxObjects || lBytes[l] + nBytes[v] > maxBytes) continue;
        if (weight[l] > bestWeight || (weight[l] === bestWeight && l < best)) {
          best = l;
          bestWeight = weight[l];
        }
      }
      if (best !== own) {
        lObjects[own] -= nObjects[v];
        lBytes[own] -= nBytes[v];
        lObjects[best] += nObjects[v];
        lBytes[best] += nBytes[v];
        label[v] = best;
        moved++;
      }
    }
    progress(`grouping, round ${round + 1}: ${moved} moved`);
    if (!moved) break;
  }

  // groups into parts: the full ones as they are, the small ones packed by neighbourhood, shared nodes on their own
  const members = new Map();
  for (let v = 0; v < nodes; v++) {
    const l = hub[v] ? -1 - v : label[v];
    (members.get(l) ?? members.set(l, []).get(l)).push(v);
  }
  const groups = [...members.entries()].map(([l, vs]) => {
    let objects = 0;
    let bytes = 0;
    let k = null;
    for (const v of vs) {
      objects += nObjects[v];
      bytes += nBytes[v];
      if (k === null || nKey[v] < k) k = nKey[v];
    }
    return { hub: l < 0, nodes: vs, objects, bytes, key: k };
  });
  const parts = [];
  const pack = (list) => {
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let open = null;
    for (const g of list) {
      if (!open || open.objects + g.objects > maxObjects || open.bytes + g.bytes > maxBytes) {
        open = { nodes: [], objects: 0, bytes: 0, foundation: !!g.hub };
        parts.push(open);
      }
      open.nodes.push(...g.nodes);
      open.objects += g.objects;
      open.bytes += g.bytes;
    }
  };
  const full = (g) => g.objects >= maxObjects / 2 || g.bytes >= maxBytes / 2;
  for (const g of groups) if (!g.hub && full(g)) parts.push({ nodes: g.nodes, objects: g.objects, bytes: g.bytes, foundation: false });
  pack(groups.filter((g) => !g.hub && !full(g)));
  pack(groups.filter((g) => g.hub));

  const partOfNode = new Int32Array(nodes);
  parts.forEach((p, i) => {
    for (const v of p.nodes) partOfNode[v] = i;
  });
  const partOf = new Int32Array(n);
  for (let i = 0; i < n; i++) partOf[i] = partOfNode[nodeOf[i]];
  return {
    partOf,
    count: parts.length,
    foundation: Uint8Array.from(parts, (p) => (p.foundation ? 1 : 0)),
    stats: { circles, largestCircle: largest, objectsInCirclesTooLarge: split, shared: hubs },
  };
}

/**
 * The order of the parts. A part needs another when one of its nodes needs one of the other's. Parts in a circle share a
 * wave. A foundation part does not wait for a part that is not one: a shared node goes first, and what it uses from
 * later parts it reads in the old version until a later check.
 * Returns { wave: Int32Array per part (1 = first), waves }.
 */
export function waves(graph, partOf, count, foundation = new Uint8Array(count)) {
  const links = Array.from({ length: count }, () => new Set());
  const n = graph.off.length - 1;
  for (let i = 0; i < n; i++) {
    const a = partOf[i];
    for (let k = graph.off[i]; k < graph.off[i + 1]; k++) {
      const b = partOf[graph.adj[k]];
      if (a === b) continue;
      if (foundation[a] && !foundation[b]) continue;
      links[a].add(b);
    }
  }
  const lists = links.map((s) => Int32Array.from(s));
  const pg = csrOf(lists);
  const { comp, count: comps } = components(pg);
  // a component's number comes after everything it needs: one pass gives the longest way down
  const level = new Int32Array(comps).fill(1);
  const byComp = Array.from({ length: comps }, () => []);
  for (let p = 0; p < count; p++) byComp[comp[p]].push(p);
  for (let c = 0; c < comps; c++) {
    for (const p of byComp[c]) {
      for (const q of lists[p]) {
        if (comp[q] !== c && level[comp[q]] + 1 > level[c]) level[c] = level[comp[q]] + 1;
      }
    }
  }
  const wave = new Int32Array(count);
  let most = 0;
  for (let p = 0; p < count; p++) {
    wave[p] = level[comp[p]];
    if (wave[p] > most) most = wave[p];
  }
  return { wave, waves: most };
}

/**
 * The order of a short list of named items, each with the ids it needs: [{ id, dependsOn: [ids] }]. For plans written by
 * hand or by an agent, where every item is already one part.
 * Returns { wave: Map(id -> wave, 1 = first), waves, cycles: [[ids]] (items that need each other, also an item that needs
 * itself), unknown: [{ id, needs }] (a dependency that is not in the list) }.
 */
export function dependencyWaves(items) {
  const index = new Map(items.map((item, i) => [item.id, i]));
  if (index.size !== items.length) throw new TypeError('Every item needs its own id.');
  const unknown = [];
  const lists = items.map((item) => {
    const out = [];
    for (const need of item.dependsOn ?? []) {
      if (!index.has(need)) unknown.push({ id: item.id, needs: need });
      else out.push(index.get(need));
    }
    return Int32Array.from(new Set(out));
  });
  const graph = csrOf(lists);
  const { comp, count } = components(graph);
  const members = Array.from({ length: count }, () => []);
  items.forEach((item, i) => members[comp[i]].push(item.id));
  const needsItself = (id) => lists[index.get(id)].includes(index.get(id));
  const cycles = members.filter((ids) => ids.length > 1 || needsItself(ids[0]));
  const { wave, waves: most } = waves(graph, Int32Array.from(items, (_, i) => i), items.length);
  return { wave: new Map(items.map((item, i) => [item.id, wave[i]])), waves: most, cycles, unknown };
}
