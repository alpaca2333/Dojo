// Procedural percussion, plucked strings and impact layers share a single audio clock.
export class Sound {
  ctx?: AudioContext;
  noise?: AudioBuffer;
  out?: GainNode;
  muted = false;
  beat = 0;
  next = 0;
  hitTime = 0;
  enable() {
    if (!window.AudioContext) return;
    if (!this.ctx) {
      const c = (this.ctx = new AudioContext());
      this.out = c.createGain();
      this.out.gain.value = 0.55;
      this.out.connect(c.destination);
      this.noise = c.createBuffer(1, c.sampleRate, c.sampleRate);
      const a = this.noise.getChannelData(0);
      for (let i = 0; i < a.length; i++) a[i] = Math.random() * 2 - 1;
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }
  tone(
    freq: number,
    end: number,
    len: number,
    vol: number,
    type: OscillatorType | 'noise' = 'sine',
    delay = 0,
  ) {
    const c = this.ctx;
    if (!c || this.muted) return;
    const t = c.currentTime + delay,
      g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    g.connect(this.out!);
    if (type === 'noise') {
      const source = c.createBufferSource(),
        filter = c.createBiquadFilter();
      source.buffer = this.noise!;
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(freq, t);
      filter.frequency.exponentialRampToValueAtTime(end, t + len);
      source.connect(filter).connect(g);
      source.start(t);
      source.stop(t + len);
    } else {
      const osc = c.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);
      osc.frequency.exponentialRampToValueAtTime(end, t + len);
      osc.connect(g);
      osc.start(t);
      osc.stop(t + len);
    }
  }
  play = (s: string) => {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    switch (s) {
      case 'hit':
      case 'crit':
        if (t - this.hitTime < 0.04) return;
        this.hitTime = t;
        this.tone(215, 47, 0.13, 0.32, 'triangle');
        this.tone(3600, 250, 0.1, 0.36, 'noise');
        if (s === 'crit') this.tone(1220, 890, 0.27, 0.1);
        break;
      case 'cut':
      case 'dash':
        this.tone(s === 'cut' ? 6200 : 1400, 160, 0.23, 0.32, 'noise');
        this.tone(290, 42, 0.15, 0.1);
        break;
      case 'gun':
        this.tone(220, 36, 0.15, 0.3, 'triangle');
        this.tone(5600, 800, 0.12, 0.26, 'noise');
        this.tone(1320, 470, 0.12, 0.05);
        break;
      case 'spell':
      case 'swap':
        this.tone(410, 960, 0.24, 0.1, 'triangle');
        this.tone(830, 1360, 0.21, 0.05);
        break;
      case 'hurt':
        this.tone(127, 28, 0.33, 0.34, 'sawtooth');
        this.tone(600, 95, 0.33, 0.4, 'noise');
        break;
      case 'gate':
      case 'skill':
        this.tone(138, 32, 0.85, 0.45);
        this.tone(4400, 180, 0.66, 0.38, 'noise');
        this.tone(277, 273, 1.2, 0.1, 'triangle');
        break;
      default:
        for (const [i, n] of [440, 659, 880, 988].entries())
          this.tone(n, n, 1, 0.12, 'triangle', i * 0.085);
    }
  };
  music(boss: boolean) {
    const c = this.ctx;
    if (!c || this.muted || this.next > c.currentTime) return;
    this.next = Math.max(this.next, c.currentTime - 0.03) + (boss ? 0.196 : 0.242);
    const b = this.beat++ % 32;
    if (b % 4 === 0 || b % 8 === 5) this.tone(121, 37, 0.42, b % 4 ? 0.13 : 0.23);
    if (b % 2 === 0) this.tone(3000, 600, 0.095, 0.045, 'noise');
    if (b % 8 === 0) {
      const root = [73.42, 55, 65.41, 49][b / 8];
      this.tone(root, root, 2.6, 0.12, 'triangle');
      this.tone(root * 1.5, root * 1.5, 2, 0.06);
    }
    if ([0, 3, 6, 10, 12, 15].includes(b % 16)) {
      const n = [293.66, 330, 392, 440, 523.25, 587.33][
        [0, 2, 4, 3, 1, 0, 5, 4][(b * 3 + (this.beat >> 5)) % 8]
      ];
      this.tone(n, n, 1.1, 0.066, 'triangle');
      this.tone(n * 2.01, n * 2, 0.31, 0.035);
    }
  }
}
