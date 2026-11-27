// A trained policy, as ../../ml/export_web.py writes it: policy.json with the
// layer table, the observation normaliser and the scales, and policy.bin with
// every layer's weights (float32, row-major, then its bias) back to back. The
// same file layout as the capoeira simulator's export, so the two share one
// reader. No dependencies: this file also runs under node for the parity check
// in ../../tools/check-policy.mjs.

const ACT = {
  elu: (x) => (x > 0 ? x : Math.expm1(x)),
  relu: (x) => (x > 0 ? x : 0),
  tanh: Math.tanh,
};

// Build an obs -> action function from the parsed manifest and the weight blob.
export function buildPolicy(manifest, weights) {
  const net = manifest.networks[manifest.network ?? Object.keys(manifest.networks)[0]];
  const act = ACT[manifest.activation ?? 'elu'];
  const clip = manifest.clip ?? 10;
  const mean = Float32Array.from(net.mean), std = Float32Array.from(net.std);
  const layers = net.layers.map((l) => ({
    in: l.in, out: l.out,
    w: weights.subarray(l.offset, l.offset + l.in * l.out),
    b: weights.subarray(l.offset + l.in * l.out, l.offset + l.in * l.out + l.out),
  }));
  if (layers[0].in !== mean.length) throw new Error(`policy expects ${layers[0].in} inputs, normaliser has ${mean.length}`);

  const inputs = layers[0].in;
  return (obs) => {
    if (obs.length !== inputs) throw new Error(`observation has ${obs.length} values, policy wants ${inputs}`);
    let x = new Float32Array(inputs);
    for (let i = 0; i < inputs; i++) x[i] = Math.max(-clip, Math.min(clip, (obs[i] - mean[i]) / std[i]));
    for (let li = 0; li < layers.length; li++) {
      const { w, b, out } = layers[li], last = li === layers.length - 1;
      const y = new Float32Array(out);
      for (let o = 0; o < out; o++) {
        let acc = b[o];
        const row = o * x.length;
        for (let i = 0; i < x.length; i++) acc += w[row + i] * x[i];
        y[o] = last ? acc : act(acc);
      }
      x = y;
    }
    return x;
  };
}

// Fetch a policy directory (policy.json + policy.bin) in the browser.
export async function loadPolicy(dir) {
  const [m, b] = await Promise.all([fetch(`${dir}/policy.json`), fetch(`${dir}/policy.bin`)]);
  if (!m.ok || !b.ok) throw new Error(`no policy at ${dir} (${m.status}/${b.status})`);
  const manifest = await m.json();
  const weights = new Float32Array(await b.arrayBuffer());
  return { manifest, run: buildPolicy(manifest, weights) };
}
