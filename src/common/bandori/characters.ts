/**
 * Canonical BanG Dream! character registry (45 characters, all 9 bands).
 *
 * Data source: `docs/research/05-bandori-official-story-grammar.md`
 * (section 4 "Complete Bandori Character & Band Voice Bible", lines 360-456).
 *
 * IDs 1..40 come verbatim from Bestdori `characters_main`; Ave Mujica uses
 * `337` (Uika), `338` (Mutsumi), `339` (Umiri), `340` (Nyamu), `341` (Sakiko).
 *
 * Voice-bible note: almost every character uses `私` as the default first-person
 * pronoun — do NOT force artificial quirks. Sakiko Togawa (`341`) speaks
 * `わたくし` in audio but official GBP subtitles write kanji `私`.
 */
import { BAND_IDS, type BandId } from '../assetSchema.js';
import { getBandProfile, type BandProfile } from './bands.js';

/** Localized character name triple (CN/JP display names + EN romanization). */
export interface LocalizedCharacterName {
  readonly cn: string;
  readonly jp: string;
  readonly en: string;
}

/** A single honorific / nickname the character uses toward another character. */
export interface HonorificNote {
  /** Target character's canonical id. */
  readonly targetId: number;
  /** Form of address the character uses (e.g. `有咲`, `あーりさ`, `ひーちゃん`). */
  readonly form: string;
  /** Optional context note (early→gradual, etc.). */
  readonly note?: string;
}

/** Static voice / persona metadata for one character. */
export interface CharacterProfile {
  /** Canonical Bestdori character id. */
  readonly id: number;
  /** Band the character belongs to. */
  readonly bandId: BandId;
  readonly name: LocalizedCharacterName;
  /** Canonical character accent color (`#rrggbb`, uppercase hex). */
  readonly colorCode: string;
  /** Role / instrument within the band (e.g. `Gt+Vo`, `Ba`, `Dr`, `Key`). */
  readonly role: string;
  /** School name (CN display) the character attends, if known. */
  readonly school: string;
  /** Year + class in Season 3 (e.g. `3-A`, `1年`), if known. */
  readonly yearClass: string;
  /** Default first-person pronoun (JP). */
  readonly firstPerson: string;
  /** Optional alternative / secondary first-person pronoun. */
  readonly firstPersonAlt?: string;
  /** Second-person pronouns / forms of address used toward others. */
  readonly secondPerson: readonly string[];
  /** Signature catchphrases / verbal tics (JP). */
  readonly catchphrases: readonly string[];
  /** Speaking-style notes (register, cadence, quirks). */
  readonly speakingStyle: string;
  /** How this character addresses specific bandmates / others. */
  readonly honorifics: readonly HonorificNote[];
  /** One short voice-sample note (verbatim line where available). */
  readonly voiceSample: string;
}

interface CharacterSeed {
  readonly id: number;
  readonly bandId: BandId;
  readonly name: LocalizedCharacterName;
  readonly colorCode: string;
  readonly role: string;
  readonly school: string;
  readonly yearClass: string;
  readonly firstPerson: string;
  readonly firstPersonAlt?: string;
  readonly secondPerson: readonly string[];
  readonly catchphrases: readonly string[];
  readonly speakingStyle: string;
  readonly honorifics: readonly HonorificNote[];
  readonly voiceSample: string;
}

const CHARACTER_SEEDS: readonly CharacterSeed[] = [
  // -------------------------------------------------------------------------
  // Poppin'Party (bandId: 1) — Warm, Energetic, Optimistic
  // -------------------------------------------------------------------------
  {
    id: 1,
    bandId: BAND_IDS.poppinParty,
    name: { cn: '户山 香澄', jp: '戸山 香澄', en: 'Kasumi Toyama' },
    colorCode: '#FF5522',
    role: 'Gt+Vo',
    school: '花咲川',
    yearClass: '3-A',
    firstPerson: '私',
    secondPerson: ['あなた', 'みんな'],
    catchphrases: ['キラキラドキドキ', '〜っ！！'],
    speakingStyle:
      'Hyper, starry-eyed, elongated vowels, impulsive; ends lines with `〜っ！！` and exclamation bursts.',
    honorifics: [
      { targetId: 5, form: '有咲 / あーりさ' },
      { targetId: 4, form: '沙綾' },
      { targetId: 3, form: 'りみりん' },
      { targetId: 2, form: 'おたえ' },
    ],
    voiceSample: '「あーーりさっ！　おはよーっ！！」',
  },
  {
    id: 2,
    bandId: BAND_IDS.poppinParty,
    name: { cn: '花园 多惠', jp: '花園 たえ', en: 'Tae Hanazono' },
    colorCode: '#0077DD',
    role: 'Gt',
    school: '花咲川',
    yearClass: '3-B',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['……ちょっと、楽しそうかも'],
    speakingStyle:
      'Deadpan, spacey, rabbit/meat-obsessed non-sequiturs, short calm lines; calls members by first name.',
    honorifics: [
      { targetId: 1, form: '香澄' },
      { targetId: 3, form: 'りみ' },
      { targetId: 4, form: '沙綾' },
      { targetId: 5, form: '有咲' },
    ],
    voiceSample: '「放課後、再テスト。数学」',
  },
  {
    id: 3,
    bandId: BAND_IDS.poppinParty,
    name: { cn: '牛込 里美', jp: '牛込 りみ', en: 'Rimi Ushigome' },
    colorCode: '#FF55BB',
    role: 'Ba',
    school: '花咲川',
    yearClass: '3-B',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['そうなんだ……', 'よかった'],
    speakingStyle: 'Shy, polite-soft, choco-cornet lover, worries about others; adds `ちゃん`.',
    honorifics: [
      { targetId: 1, form: '香澄ちゃん' },
      { targetId: 4, form: '沙綾ちゃん' },
      { targetId: 2, form: 'たえちゃん' },
      { targetId: 5, form: '有咲ちゃん' },
    ],
    voiceSample: '「そうなんだ……\nよかった。香澄ちゃん、ちゃんと勉強してきたんだね」',
  },
  {
    id: 4,
    bandId: BAND_IDS.poppinParty,
    name: { cn: '山吹 沙绫', jp: '山吹 沙綾', en: 'Saya Yamabuki' },
    colorCode: '#FFCC11',
    role: 'Dr',
    school: '花咲川',
    yearClass: '3-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['言ってたね', '〜だね'],
    speakingStyle: 'Reliable big-sister mediator, gentle wry teasing; calls members by first name.',
    honorifics: [
      { targetId: 1, form: '香澄' },
      { targetId: 5, form: '有咲' },
      { targetId: 3, form: 'りみ' },
      { targetId: 2, form: 'たえ' },
    ],
    voiceSample: '「言ってたね。\n香澄、今日じゅうに帰れればいいけど」',
  },
  {
    id: 5,
    bandId: BAND_IDS.poppinParty,
    name: { cn: '市谷 有咲', jp: '市ヶ谷 有咲', en: 'Arisa Ichigaya' },
    colorCode: '#AA66DD',
    role: 'Key',
    school: '花咲川',
    yearClass: '3-A',
    firstPerson: '私',
    firstPersonAlt: 'うち',
    secondPerson: ['お前', 'あんた'],
    catchphrases: ['こらっ', '〜だろっ！', '〜じゃねーか'],
    speakingStyle:
      'Classic tsundere straight-man, exasperated rough endings; signature motion `stare01`.',
    honorifics: [
      { targetId: 1, form: '香澄' },
      { targetId: 4, form: '沙綾' },
      { targetId: 3, form: 'りみ' },
      { targetId: 2, form: 'たえ' },
    ],
    voiceSample: '「こらっ、香澄っ！\nひっつくな、暑苦しいだろっ！」',
  },

  // -------------------------------------------------------------------------
  // Afterglow (bandId: 2) — Childhood-Friend Rock, Unpretentious Banter
  // -------------------------------------------------------------------------
  {
    id: 6,
    bandId: BAND_IDS.afterglow,
    name: { cn: '美竹 兰', jp: '美竹 蘭', en: 'Ran Mitake' },
    colorCode: '#EE0022',
    role: 'Gt+Vo',
    school: '羽丘',
    yearClass: '3-A',
    firstPerson: '私',
    secondPerson: ['お前'],
    catchphrases: ['いつも通り'],
    speakingStyle: 'Terse, guarded, secretly loyal; motion `pui01`; calls members by first name.',
    honorifics: [
      { targetId: 7, form: 'モカ' },
      { targetId: 8, form: 'ひまり' },
      { targetId: 9, form: '巴' },
      { targetId: 10, form: 'つぐみ' },
    ],
    voiceSample: '「……『いつも通り』だね」',
  },
  {
    id: 7,
    bandId: BAND_IDS.afterglow,
    name: { cn: '青叶 摩卡', jp: '青葉 モカ', en: 'Moca Aoba' },
    colorCode: '#00CCAA',
    role: 'Gt',
    school: '羽丘',
    yearClass: '3-A',
    firstPerson: 'あたし',
    secondPerson: ['あなた'],
    catchphrases: ['〜っしょー', '〜～'],
    speakingStyle: 'Drawling, lazy-teasing, bread-obsessed; signature motion `niyaniya01`.',
    honorifics: [
      { targetId: 8, form: 'ひーちゃん' },
      { targetId: 6, form: '蘭' },
      { targetId: 10, form: 'つぐ' },
      { targetId: 9, form: 'ともちん' },
    ],
    voiceSample: '「そんなこと言ってるけど～\nひーちゃん、Aメロんとこミスったっしょー」',
  },
  {
    id: 8,
    bandId: BAND_IDS.afterglow,
    name: { cn: '上原 绯玛丽', jp: '上原 ひまり', en: 'Himari Uehara' },
    colorCode: '#FF9999',
    role: 'Ba',
    school: '羽丘',
    yearClass: '3-A',
    firstPerson: '私',
    secondPerson: ['みんな'],
    catchphrases: ['えいえいおー！', '〜ってね〜！'],
    speakingStyle:
      'Loud cheerful self-proclaimed leader, bubbly; calls all by first name/nickname.',
    honorifics: [
      { targetId: 7, form: 'モカ' },
      { targetId: 6, form: '蘭' },
      { targetId: 9, form: '巴' },
      { targetId: 10, form: 'つぐ' },
    ],
    voiceSample:
      '「うんうんっ、私達の幼なじみパワー最強って感じ！？\n我らAfterglowにコワイものなしっ！　ってね～！」',
  },
  {
    id: 9,
    bandId: BAND_IDS.afterglow,
    name: { cn: '宇田川 巴', jp: '宇田川 巴', en: 'Tomoe Udagawa' },
    colorCode: '#BB0033',
    role: 'Dr',
    school: '羽丘',
    yearClass: '3-A',
    firstPerson: '私',
    secondPerson: ['お前'],
    catchphrases: ['〜な', '〜だぞ', '〜しとけよ？'],
    speakingStyle: 'Tomboyish, cool big-sister; calls all by first name.',
    honorifics: [
      { targetId: 6, form: '蘭' },
      { targetId: 7, form: 'モカ' },
      { targetId: 8, form: 'ひまり' },
      { targetId: 10, form: 'つぐみ' },
    ],
    voiceSample: '「……よし。 今の曲、いいカンジに仕上がってきたな」',
  },
  {
    id: 10,
    bandId: BAND_IDS.afterglow,
    name: { cn: '羽泽 鸫', jp: '羽沢 つぐみ', en: 'Tsugumi Hazawa' },
    colorCode: '#FFEE88',
    role: 'Key',
    school: '羽丘',
    yearClass: '3-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['つぐってる', '〜だもんね！'],
    speakingStyle: 'Earnest, hardworking peacemaker, slight stammer when flustered; adds `ちゃん`.',
    honorifics: [
      { targetId: 6, form: '蘭ちゃん' },
      { targetId: 8, form: 'ひまりちゃん' },
      { targetId: 7, form: 'モカちゃん' },
      { targetId: 9, form: '巴ちゃん' },
    ],
    voiceSample:
      '「蘭ちゃんの『いつも通り』は『いつも通り最高』っていう、\nいい意味の言葉だもんね！」',
  },

  // -------------------------------------------------------------------------
  // Hello, Happy World! (bandId: 3) — Theatrical Chaos & Pure Joy
  // -------------------------------------------------------------------------
  {
    id: 11,
    bandId: BAND_IDS.helloHappyWorld,
    name: { cn: '弦卷 心', jp: '弦巻 こころ', en: 'Kokoro Tsurumaki' },
    colorCode: '#FFEE22',
    role: 'Vo',
    school: '花咲川',
    yearClass: '3-E',
    firstPerson: 'あたし',
    secondPerson: ['みんな'],
    catchphrases: ['ハッピー！', '世界を笑顔に！', '〜かしらっ'],
    speakingStyle:
      'Boundless rich-girl whimsy, ignores mundane logic; bursts of `♪` and exclamation.',
    honorifics: [
      { targetId: 12, form: '薫' },
      { targetId: 13, form: 'はぐみ' },
      { targetId: 14, form: '花音' },
      { targetId: 15, form: '美咲' },
    ],
    voiceSample: '「このあたしが楽しいことを探さないで、なにするの？」',
  },
  {
    id: 12,
    bandId: BAND_IDS.helloHappyWorld,
    name: { cn: '濑田 薰', jp: '瀬田 薫', en: 'Kaoru Seta' },
    colorCode: '#AA33CC',
    role: 'Gt',
    school: '四ツ葉女大',
    yearClass: '1-C',
    firstPerson: '私',
    secondPerson: ['子猫ちゃん'],
    catchphrases: ['儚い', '子猫ちゃん', 'ふ……'],
    speakingStyle: 'Theatrical Shakespearean prince persona; long poetic 3-line speeches.',
    honorifics: [
      { targetId: 11, form: 'こころ' },
      { targetId: 13, form: 'はぐみ' },
      { targetId: 14, form: '花音' },
      { targetId: 15, form: '美咲' },
    ],
    voiceSample:
      '「ああ……！　また……私の美しさのせいで……！\nかのシェイクスピア曰く、これは運命なのか。」',
  },
  {
    id: 13,
    bandId: BAND_IDS.helloHappyWorld,
    name: { cn: '北泽 育美', jp: '北沢 はぐみ', en: 'Hagumi Kitazawa' },
    colorCode: '#FF9922',
    role: 'Ba',
    school: '花咲川',
    yearClass: '3-E',
    firstPerson: 'はぐみ',
    secondPerson: ['みんな'],
    catchphrases: ['〜だよ！', '逆転するから！'],
    speakingStyle: 'Sporty tomboy puppy energy; refers to herself in third person (`はぐみ`).',
    honorifics: [
      { targetId: 11, form: 'こころん' },
      { targetId: 12, form: 'かーくん' },
      { targetId: 15, form: 'みーくん' },
      { targetId: 14, form: 'かのちゃん' },
    ],
    voiceSample: '「こころん！　まだお花見は終わってないよ！……はぐみ、絶対に逆転するから！」',
  },
  {
    id: 14,
    bandId: BAND_IDS.helloHappyWorld,
    name: { cn: '松原 花音', jp: '松原 花音', en: 'Kanon Matsubara' },
    colorCode: '#44DDFF',
    role: 'Dr',
    school: '慶鵬女大',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['ふえぇ…', 'ご、ごめんなさい……っ'],
    speakingStyle: 'Timid, easily lost, stuttering; jellyfish-lover; adds `ちゃん`/`さん`.',
    honorifics: [
      { targetId: 11, form: 'こころちゃん' },
      { targetId: 12, form: '薫さん' },
      { targetId: 13, form: 'はぐみちゃん' },
      { targetId: 15, form: '美咲さん' },
    ],
    voiceSample: '「ご、ごめんなさい……っ。\n私っ、道に迷って……」',
  },
  {
    id: 15,
    bandId: BAND_IDS.helloHappyWorld,
    name: { cn: '米歇尔 / 奥泽 美咲', jp: 'ミッシェル (奥沢 美咲)', en: 'Misaki Okusawa' },
    colorCode: '#006699',
    role: 'DJ',
    school: '花咲川',
    yearClass: '3-E',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['はぁ…', 'やっぱ辞めておこうかな……？'],
    speakingStyle: 'Dry, exhausted straight-man surrounded by idiots.',
    honorifics: [
      { targetId: 11, form: 'こころ' },
      { targetId: 13, form: 'はぐみ' },
      { targetId: 14, form: '花音さん' },
      { targetId: 12, form: '薫さん' },
    ],
    voiceSample: '「なーんかこのバイト募集サイト、ちょっと怪しいし、\nやっぱ辞めておこうかな……？」',
  },

  // -------------------------------------------------------------------------
  // Pastel＊Palettes (bandId: 4) — Earnest Idol Industry Contrast
  // -------------------------------------------------------------------------
  {
    id: 16,
    bandId: BAND_IDS.pastelPalettes,
    name: { cn: '丸山 彩', jp: '丸山 彩', en: 'Aya Maruyama' },
    colorCode: '#FF88BB',
    role: 'Vo',
    school: '四ツ葉女大',
    yearClass: '1-B',
    firstPerson: '私',
    secondPerson: ['みなさん'],
    catchphrases: ['まんまるお山に彩りを！', 'おはようございますっ！'],
    speakingStyle: 'Hardworking crybaby idol, polite `です/ます`, flustered exclamations.',
    honorifics: [
      { targetId: 18, form: '千聖ちゃん' },
      { targetId: 17, form: '日菜ちゃん' },
      { targetId: 19, form: '麻弥ちゃん' },
      { targetId: 20, form: 'イヴちゃん' },
    ],
    voiceSample: '「おはようございますっ！」',
  },
  {
    id: 17,
    bandId: BAND_IDS.pastelPalettes,
    name: { cn: '冰川 日菜', jp: '氷川 日菜', en: 'Hina Hikawa' },
    colorCode: '#55DDEE',
    role: 'Gt',
    school: '慶鵬女大',
    yearClass: '1-B',
    firstPerson: 'あたし',
    secondPerson: ['あなた'],
    catchphrases: ['るんっ♪', '〜だよねー', '〜じゃん'],
    speakingStyle: 'Effortless genius, breezy elongated vowels.',
    honorifics: [
      { targetId: 22, form: 'おねーちゃん' },
      { targetId: 16, form: '彩ちゃん' },
      { targetId: 18, form: '千聖ちゃん' },
      { targetId: 19, form: '麻弥ちゃん' },
      { targetId: 20, form: 'イヴちゃん' },
    ],
    voiceSample: '「じゃあじゃあ、ミーティング、はじめようよ！」',
  },
  {
    id: 18,
    bandId: BAND_IDS.pastelPalettes,
    name: { cn: '白鹭 千圣', jp: '白鷺 千聖', en: 'Chisato Shirasagi' },
    colorCode: '#FFEEAA',
    role: 'Ba',
    school: '四ツ葉女大',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['〜かしら？', '〜のよ', '〜わね'],
    speakingStyle:
      'Composed former child actress, poised feminine endings; candid/sharp when realistic.',
    honorifics: [
      { targetId: 16, form: '彩ちゃん' },
      { targetId: 17, form: '日菜ちゃん' },
      { targetId: 19, form: '麻弥ちゃん' },
      { targetId: 20, form: 'イヴちゃん' },
    ],
    voiceSample: '「……次は、私が自己紹介していいかしら？」',
  },
  {
    id: 19,
    bandId: BAND_IDS.pastelPalettes,
    name: { cn: '大和 麻弥', jp: '大和 麻弥', en: 'Maya Yamato' },
    colorCode: '#99DD88',
    role: 'Dr',
    school: '慶鵬女大',
    yearClass: '1-B',
    firstPerson: 'ジブン',
    secondPerson: ['あなた'],
    catchphrases: ['〜ですね', 'ふへへ'],
    speakingStyle: 'Gear-nerd studio drummer, polite deferential; adds `さん`.',
    honorifics: [
      { targetId: 16, form: '彩さん' },
      { targetId: 18, form: '千聖さん' },
      { targetId: 17, form: '日菜さん' },
      { targetId: 20, form: 'イヴさん' },
    ],
    voiceSample: '「ジブンもその名前には聞き覚えがありますね」',
  },
  {
    id: 20,
    bandId: BAND_IDS.pastelPalettes,
    name: { cn: '若宫 伊芙', jp: '若宮 イヴ', en: 'Eve Wakamiya' },
    colorCode: '#DDBBFF',
    role: 'Key',
    school: '花咲川',
    yearClass: '3-B',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['ブシドー！', 'おはようございます！'],
    speakingStyle:
      'Finnish-Japanese samurai fangirl, ultra-polite, literal JP idioms (`寄り合い`→`ミーティング`).',
    honorifics: [
      { targetId: 16, form: '彩さん' },
      { targetId: 18, form: '千聖さん' },
      { targetId: 17, form: '日菜さん' },
      { targetId: 19, form: '麻弥さん' },
    ],
    voiceSample: '「おはようございます！　今日は寄り合いがあると聞いてきました！」',
  },

  // -------------------------------------------------------------------------
  // Roselia (bandId: 5) — Stoic Devotion, Gothic Aesthetics & Secret Softness
  // -------------------------------------------------------------------------
  {
    id: 21,
    bandId: BAND_IDS.roselia,
    name: { cn: '凑 友希那', jp: '湊 友希那', en: 'Yukina Minato' },
    colorCode: '#881188',
    role: 'Vo',
    school: '四ツ葉女大',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['興味ない。', '〜わ', '〜の'],
    speakingStyle:
      'Clipped, uncompromising, formal-cool; obsessed with music/cats; motion `pui01`.',
    honorifics: [
      { targetId: 23, form: 'リサ' },
      { targetId: 22, form: '紗夜' },
      { targetId: 24, form: 'あこ' },
      { targetId: 25, form: '燐子' },
    ],
    voiceSample: '「興味ない。……今日は入り時間早いの。急ぐから」',
  },
  {
    id: 22,
    bandId: BAND_IDS.roselia,
    name: { cn: '冰川 纱夜', jp: '氷川 紗夜', en: 'Sayo Hikawa' },
    colorCode: '#00AABB',
    role: 'Gt',
    school: '慶鵬女大',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['ええ。賛成よ', '〜でしょうか', '〜ね'],
    speakingStyle:
      'Strict perfectionist, polite to strangers (`〜でしょうか`), cool-composed to bandmates.',
    honorifics: [
      { targetId: 21, form: '湊さん / 友希那さん', note: 'early → gradual' },
      { targetId: 23, form: 'リサ' },
      { targetId: 24, form: 'あこ' },
      { targetId: 25, form: '燐子' },
    ],
    voiceSample: '「３曲目は……このまま勢いにのっていくか、\n緩急をつけるべきか、考えどころね」',
  },
  {
    id: 23,
    bandId: BAND_IDS.roselia,
    name: { cn: '今井 莉莎', jp: '今井 リサ', en: 'Lisa Imai' },
    colorCode: '#DD2200',
    role: 'Ba',
    school: '四ツ葉女大',
    yearClass: '1-A',
    firstPerson: 'アタシ',
    secondPerson: ['あなた'],
    catchphrases: ['友希那ーっ☆', 'ごめ〜ん！', '〜だぞー？'],
    speakingStyle: 'Warm gyaru mom-friend, upbeat teasing.',
    honorifics: [
      { targetId: 21, form: '友希那' },
      { targetId: 22, form: '紗夜' },
      { targetId: 24, form: 'あこ' },
      { targetId: 25, form: '燐子' },
    ],
    voiceSample: '「友希那ーっ☆\nアタシ、今から新しくできたアクセショップ行くんだ。」',
  },
  {
    id: 24,
    bandId: BAND_IDS.roselia,
    name: { cn: '宇田川 亚子', jp: '宇田川 あこ', en: 'Ako Udagawa' },
    colorCode: '#DD0088',
    role: 'Dr',
    school: '羽丘',
    yearClass: '2-A',
    firstPerson: 'あこ',
    secondPerson: ['あなた'],
    catchphrases: ['超超カッコよかった！', '暗黒', '〜だもん！'],
    speakingStyle:
      'Chuunibyou gamer kid; signature motions `chuni01`/`chuni02`; refers to herself as `あこ`.',
    honorifics: [
      { targetId: 9, form: 'おねーちゃん' },
      { targetId: 25, form: 'りんりん' },
      { targetId: 21, form: '友希那さん' },
      { targetId: 22, form: '紗夜さん' },
      { targetId: 23, form: 'リサさん' },
    ],
    voiceSample: '「うん！　超超カッコよかったね！\nさっすが、おねーちゃんだよ！」',
  },
  {
    id: 25,
    bandId: BAND_IDS.roselia,
    name: { cn: '白金 燐子', jp: '白金 燐子', en: 'Rinko Shirokane' },
    colorCode: '#BBBBBB',
    role: 'Key',
    school: '四ツ葉女大',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['こんにちは。', '……うん……'],
    speakingStyle: 'Soft-spoken, hesitant ellipses, gamer/costume seamstress.',
    honorifics: [
      { targetId: 24, form: 'あこちゃん' },
      { targetId: 21, form: '友希那さん' },
      { targetId: 22, form: '紗夜さん' },
      { targetId: 23, form: 'リサさん' },
    ],
    voiceSample: '「こんにちは。あこちゃん。\n……うん……今日も……かっこいいね」',
  },

  // -------------------------------------------------------------------------
  // Morfonica (bandId: 21) — Tsukinomori Elegance, Insecurity & Growth
  // -------------------------------------------------------------------------
  {
    id: 26,
    bandId: BAND_IDS.morfonica,
    name: { cn: '仓田 真白', jp: '倉田 ましろ', en: 'Mashiro Kurata' },
    colorCode: '#6677CC',
    role: 'Vo',
    school: '月ノ森',
    yearClass: '2-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['し、失礼しました……', 'はあ、ここならと思ったけど'],
    speakingStyle:
      'Anxious, poetic inner monologues (`lipSyncMode: 2`), soft apologetic; signature motion `uziuzi01`.',
    honorifics: [
      { targetId: 27, form: '透子ちゃん' },
      { targetId: 28, form: '七深ちゃん' },
      { targetId: 29, form: 'つくしちゃん' },
      { targetId: 30, form: '瑠唯さん' },
    ],
    voiceSample: '「し、失礼しました……」「はあ、ここならと思ったけど合唱部もダメだ……」',
  },
  {
    id: 27,
    bandId: BAND_IDS.morfonica,
    name: { cn: '桐谷 透子', jp: '桐ヶ谷 透子', en: 'Toko Kirigaya' },
    colorCode: '#EE6666',
    role: 'Gt',
    school: '月ノ森',
    yearClass: '2-A',
    firstPerson: '私',
    firstPersonAlt: 'あたし / うち',
    secondPerson: ['あなた'],
    catchphrases: ['マジ', '〜じゃん！', 'ん～……'],
    speakingStyle: 'Trendy fashion influencer gyaru.',
    honorifics: [
      { targetId: 26, form: 'ましろっち' },
      { targetId: 30, form: '瑠唯っち' },
      { targetId: 28, form: '七深' },
      { targetId: 29, form: 'つくし' },
    ],
    voiceSample: '「ホントだ！\n理事長、マジ学生のときから理事長じゃん！」',
  },
  {
    id: 28,
    bandId: BAND_IDS.morfonica,
    name: { cn: '广町 七深', jp: '広町 七深', en: 'Nanami Hiromachi' },
    colorCode: '#EE7744',
    role: 'Ba',
    school: '月ノ森',
    yearClass: '2-B',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['普通', '〜だよね'],
    speakingStyle: 'Unhurried, eccentric genius hiding behind "普通" (normal); soft airy pacing.',
    honorifics: [
      { targetId: 26, form: 'ましろちゃん' },
      { targetId: 27, form: '透子ちゃん' },
      { targetId: 29, form: 'つくしちゃん' },
      { targetId: 30, form: '瑠唯さん' },
    ],
    voiceSample:
      '（profile verified from Bestdori API; no verified episode line in our 26-episode corpus）',
  },
  {
    id: 29,
    bandId: BAND_IDS.morfonica,
    name: { cn: '二叶 筑紫', jp: '二葉 つくし', en: 'Tsukushi Futaba' },
    colorCode: '#EE7788',
    role: 'Dr',
    school: '月ノ森',
    yearClass: '2-B',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['〜なの！', '〜よ！', 'ごきげんよう'],
    speakingStyle:
      'Striving class-rep bravado, cracks easily when praised/flustered; formal `ごきげんよう` early.',
    honorifics: [
      { targetId: 26, form: '倉田さん → ましろちゃん', note: 'early → gradual' },
      { targetId: 27, form: '透子ちゃん' },
      { targetId: 28, form: '七深ちゃん' },
      { targetId: 30, form: '瑠唯さん' },
    ],
    voiceSample: '「もう、二葉だよ！\n学級委員長の二葉つくし！」',
  },
  {
    id: 30,
    bandId: BAND_IDS.morfonica,
    name: { cn: '八潮 瑠唯', jp: '八潮 瑠唯', en: 'Rui Yashio' },
    colorCode: '#669988',
    role: 'Vn',
    school: '月ノ森',
    yearClass: '2-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['〜ですね', '〜でしょう'],
    speakingStyle: 'Hyper-rational, aloof polite; uses surname + `さん` for bandmates.',
    honorifics: [
      { targetId: 26, form: '倉田さん' },
      { targetId: 27, form: '桐ヶ谷さん' },
      { targetId: 28, form: '広町さん' },
      { targetId: 29, form: '二葉さん' },
    ],
    voiceSample:
      '（profile verified from Bestdori API; no verified episode line in our 26-episode corpus）',
  },

  // -------------------------------------------------------------------------
  // RAISE A SUILEN (bandId: 18) — Fierce Pro Ambition & Sharp Contrasts
  // -------------------------------------------------------------------------
  {
    id: 31,
    bandId: BAND_IDS.raiseASuilen,
    name: { cn: '和奏 瑞依', jp: '和奏 レイ', en: 'Rei Wakana (LAYER)' },
    colorCode: '#CC0000',
    role: 'Ba+Vo',
    school: '芸術学院',
    yearClass: '3年 音楽科',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['妥協するわけじゃないけど', 'けど、このままずっと'],
    speakingStyle: 'Mature, grounded, pragmatic pro session bassist; calm conversational tone.',
    honorifics: [
      { targetId: 2, form: 'おたえ' },
      { targetId: 32, form: '六花' },
      { targetId: 33, form: 'ますき' },
      { targetId: 34, form: '令王那' },
      { targetId: 35, form: 'チュチュ' },
    ],
    voiceSample:
      '「妥協するわけじゃないけど」「けど、このままずっと打ち込みのギターでライブするの？」',
  },
  {
    id: 32,
    bandId: BAND_IDS.raiseASuilen,
    name: { cn: '朝日 六花', jp: '朝日 六花', en: 'Rokka Asahi (LOCK)' },
    colorCode: '#AAEE22',
    role: 'Gt',
    school: '羽丘',
    yearClass: '2-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['でら', '〜ってまった'],
    speakingStyle:
      'Earnest, starry-eyed PoPiPa fangirl, Gifu dialect; polite to seniors (`ポピパさん`, `Afterglowさん`).',
    honorifics: [
      { targetId: 31, form: 'レイさん' },
      { targetId: 33, form: 'ますきさん' },
      { targetId: 34, form: '令王那さん' },
      { targetId: 35, form: 'チュチュさん' },
    ],
    voiceSample: '「Afterglowさんの演奏、でらカッコよかった〜！」',
  },
  {
    id: 33,
    bandId: BAND_IDS.raiseASuilen,
    name: { cn: '佐藤 益木', jp: '佐藤 ますき', en: 'Masuki Sato (MASKING)' },
    colorCode: '#EEBB44',
    role: 'Dr',
    school: '白雪',
    yearClass: '3-B',
    firstPerson: '私',
    firstPersonAlt: 'アタシ',
    secondPerson: ['お前'],
    catchphrases: ['は？', '〜のかよ？', '妥協すんのかよ？'],
    speakingStyle: 'Blunt delinquent-look exterior, sweet inside.',
    honorifics: [
      { targetId: 31, form: 'レイ' },
      { targetId: 32, form: '六花' },
      { targetId: 34, form: 'パレオ' },
      { targetId: 35, form: 'チュチュ' },
    ],
    voiceSample: '「は？　妥協すんのかよ？」',
  },
  {
    id: 34,
    bandId: BAND_IDS.raiseASuilen,
    name: { cn: '鳰原 令王那', jp: '鳰原 令王那', en: 'Reona Nyubara (PAREO)' },
    colorCode: '#FF99BB',
    role: 'Key',
    school: '加茂川中央',
    yearClass: '中3-7',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['はいチュチュ様！', 'ただいまジャーキーをお持ちします！'],
    speakingStyle: 'Idol-devoted dual mode: ultra-polite keigo (`です/ます`).',
    honorifics: [
      { targetId: 35, form: 'チュチュ様' },
      { targetId: 31, form: 'レイさん' },
      { targetId: 32, form: '六花さん' },
      { targetId: 33, form: 'ますきさん' },
    ],
    voiceSample: '「はいチュチュ様！\nただいまジャーキーをお持ちします！」',
  },
  {
    id: 35,
    bandId: BAND_IDS.raiseASuilen,
    name: { cn: '珠手 知由', jp: '珠手 ちゆ', en: 'Chiyu Tamade (CHU²)' },
    colorCode: '#00BBFF',
    role: 'DJ',
    school: 'セロシア国際',
    yearClass: '3年',
    firstPerson: 'ワタシ',
    secondPerson: ['あなた'],
    catchphrases: ['No, thank you.', 'Sweet', 'Perfect'],
    speakingStyle: 'Arrogant genius producer, code-switches English; jerky-obsessed.',
    honorifics: [
      { targetId: 31, form: 'LAYER' },
      { targetId: 32, form: 'LOCK' },
      { targetId: 33, form: 'MASKING' },
      { targetId: 34, form: 'PAREO' },
    ],
    voiceSample: '「ワタシがプロデュースするバンドは、\n全てがSweetでPerfectでなければならない！」',
  },

  // -------------------------------------------------------------------------
  // MyGO!!!!! (bandId: 45) — Raw Emotional Friction, Silence & Brevity
  // -------------------------------------------------------------------------
  {
    id: 36,
    bandId: BAND_IDS.mygo,
    name: { cn: '高松 灯', jp: '高松 燈', en: 'Tomori Takamatsu' },
    colorCode: '#77BBDD',
    role: 'Vo',
    school: '羽丘',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['……本当に、やめちゃうの？', '犬の形の石……'],
    speakingStyle:
      'Quiet, vulnerable, poetic concrete imagery (stones, band-aids, leaves), heavy `……` pauses.',
    honorifics: [
      { targetId: 341, form: '祥ちゃん' },
      { targetId: 37, form: 'あのんちゃん' },
      { targetId: 39, form: 'そよちゃん' },
      { targetId: 40, form: 'りっきー' },
    ],
    voiceSample: '「……本当に、やめちゃうの？」「犬の形の石……\nこっちは……猫かも」',
  },
  {
    id: 37,
    bandId: BAND_IDS.mygo,
    name: { cn: '千早 爱音', jp: '千早 愛音', en: 'Anon Chihaya' },
    colorCode: '#FF8899',
    role: 'Gt',
    school: '羽丘',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['あー……ともりん、かなり混乱してそう'],
    speakingStyle:
      'Upbeat, approval-seeking, self-conscious monologues (`lipSyncMode: 2`), casual trendy cadence.',
    honorifics: [
      { targetId: 36, form: 'ともりん' },
      { targetId: 39, form: 'そよりん' },
      { targetId: 40, form: 'りっきー' },
      { targetId: 38, form: 'らーなちゃん' },
    ],
    voiceSample: '「（あー……ともりん、かなり混乱してそう）」',
  },
  {
    id: 38,
    bandId: BAND_IDS.mygo,
    name: { cn: '要 乐奈', jp: '要 楽奈', en: 'Rana Kaname' },
    colorCode: '#77DD77',
    role: 'Gt',
    school: '花咲川',
    yearClass: '中3-A',
    firstPerson: '私',
    secondPerson: ['あんた'],
    catchphrases: ['バンドやる。スコア見せて'],
    speakingStyle:
      'Stray-cat minimal declarative utterances (often ≤12 JP chars, no filler); matcha/guitar obsession.',
    honorifics: [
      { targetId: 36, form: '燈' },
      { targetId: 37, form: '愛音' },
      { targetId: 39, form: 'そよ' },
      { targetId: 40, form: '立希' },
    ],
    voiceSample: '「バンドやる。スコア見せて」',
  },
  {
    id: 39,
    bandId: BAND_IDS.mygo,
    name: { cn: '长崎 爽世', jp: '長崎 そよ', en: 'Soyo Nagasaki' },
    colorCode: '#FFDD88',
    role: 'Ba',
    school: '月ノ森',
    yearClass: '1-A',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['〜だよ？', 'ずっと心配してたんだよ？'],
    speakingStyle:
      'Soft maternal veneer masking sharp passive-aggression/obsession when threatened.',
    honorifics: [
      { targetId: 341, form: '祥ちゃん' },
      { targetId: 37, form: 'あのんちゃん' },
      { targetId: 36, form: 'ともりん' },
      { targetId: 40, form: 'りっきー' },
    ],
    voiceSample: '「ずっと心配してたんだよ？\n学校休んでるし、返事も全然ないから――」',
  },
  {
    id: 40,
    bandId: BAND_IDS.mygo,
    name: { cn: '椎名 立希', jp: '椎名 立希', en: 'Taki Shina' },
    colorCode: '#7777AA',
    role: 'Dr',
    school: '花咲川',
    yearClass: '1-B',
    firstPerson: '私',
    secondPerson: ['お前', 'あんた'],
    catchphrases: ['てか', 'なんで黙ってんの', 'は？'],
    speakingStyle: 'Short-tempered, protective of Tomori, blunt clipped interrogatives.',
    honorifics: [
      { targetId: 341, form: '祥子' },
      { targetId: 36, form: '燈' },
      { targetId: 37, form: '愛音' },
      { targetId: 39, form: 'そよ' },
      { targetId: 38, form: '楽奈' },
    ],
    voiceSample: '「……燈が聞いてるんだけど。\nなんで黙ってんの」',
  },

  // -------------------------------------------------------------------------
  // Ave Mujica (bandId: 46) — Gothic Aristocracy, Masks & Psychological Tension
  // -------------------------------------------------------------------------
  {
    id: 337,
    bandId: BAND_IDS.aveMujica,
    name: { cn: '三角 初华', jp: '三角 初華', en: 'Uika Misumi (Doloris)' },
    colorCode: '#BB9955',
    role: 'Gt+Vo',
    school: '花咲川',
    yearClass: '1年',
    firstPerson: '私',
    firstPersonAlt: '僕',
    secondPerson: ['あなた'],
    catchphrases: ['……CRYCHICのこと、聞きたくて', 'さきちゃん……泣いてる……'],
    speakingStyle:
      'Gentle, soft-spoken idol (sumimi) hiding yearning for Sakiko; daily `私`, Doloris stage persona `僕`.',
    honorifics: [
      { targetId: 341, form: 'さきちゃん' },
      { targetId: 338, form: '睦ちゃん' },
    ],
    voiceSample: '「……CRYCHICのこと、聞きたくて」「さきちゃん……泣いてる……」',
  },
  {
    id: 338,
    bandId: BAND_IDS.aveMujica,
    name: { cn: '若叶 睦', jp: '若葉 睦', en: 'Mutsumi Wakaba (Mortis)' },
    colorCode: '#779977',
    role: 'Gt',
    school: '月ノ森',
    yearClass: '1年',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['……何の音楽を奏でるの？', '…………'],
    speakingStyle: 'Extreme economy of words, flat affective cadence, long silences (`…………`).',
    honorifics: [
      { targetId: 341, form: '祥子' },
      { targetId: 337, form: '初華' },
    ],
    voiceSample: '「私は……バンド、楽しいって思ったこと一度もない」「……何の音楽を奏でるの？」',
  },
  {
    id: 339,
    bandId: BAND_IDS.aveMujica,
    name: { cn: '八幡 海铃', jp: '八幡 海鈴', en: 'Umiri Yahata (Timoris)' },
    colorCode: '#335566',
    role: 'Ba',
    school: '花咲川',
    yearClass: '1年',
    firstPerson: '私',
    secondPerson: ['あなた'],
    catchphrases: ['スケジュール', '〜ですね'],
    speakingStyle:
      'Stoic, businesslike mercenary bassist (polite, dry, schedules/professionalism); franchise reference, not in our 26 GBP episodes.',
    honorifics: [
      { targetId: 341, form: '祥子' },
      { targetId: 337, form: '初華' },
    ],
    voiceSample: '（franchise reference; not in our 26 GBP episodes）',
  },
  {
    id: 340,
    bandId: BAND_IDS.aveMujica,
    name: { cn: '祐天寺 若麦', jp: '祐天寺 にゃむ', en: 'Nyamu Yūtenji (Amoris)' },
    colorCode: '#AA4477',
    role: 'Dr',
    school: '都立芸術学院',
    yearClass: '1年',
    firstPerson: 'あたし',
    firstPersonAlt: 'にゃむち',
    secondPerson: ['あなた'],
    catchphrases: ['にゃむち', '〜でしょ'],
    speakingStyle:
      'Ambitious beauty influencer streamer; pragmatic, sharp-tongued, theatrical ambition; franchise reference, not in our 26 GBP episodes.',
    honorifics: [
      { targetId: 341, form: '祥子' },
      { targetId: 337, form: '初華' },
    ],
    voiceSample: '（franchise reference; not in our 26 GBP episodes）',
  },
  {
    id: 341,
    bandId: BAND_IDS.aveMujica,
    name: { cn: '丰川 祥子', jp: '豊川 祥子', en: 'Sakiko Togawa (Oblivionis)' },
    colorCode: '#7799CC',
    role: 'Key',
    school: '羽丘',
    yearClass: '1年',
    firstPerson: '私',
    firstPersonAlt: 'わたくし',
    secondPerson: ['あなた'],
    catchphrases: ['〜ですわ', '〜ますの', '〜でしょう？', '〜ちょうだい'],
    speakingStyle:
      'Crisp ojōsama register masking pride, guilt & severity. Spoken `わたくし`; official GBP subtitles write kanji `私`.',
    honorifics: [
      { targetId: 36, form: '燈' },
      { targetId: 39, form: 'そよさん / そよ', note: 'later → plain' },
      { targetId: 338, form: '睦' },
    ],
    voiceSample:
      '「……CRYCHICを、やめさせていただきますわ」「私は、睦の苦しみに気付きながらも手を差し伸べず、\nあげくAve Mujicaに利用した」',
  },
];

/** Attach the band profile's bandId to a seed (validates every seed's bandId). */
function toCharacterProfile(seed: CharacterSeed): CharacterProfile {
  const band: BandProfile | undefined = getBandProfile(seed.bandId);
  if (!band) {
    throw new Error(`Character ${seed.id} references unknown bandId ${seed.bandId}`);
  }
  return {
    id: seed.id,
    bandId: seed.bandId,
    name: seed.name,
    colorCode: seed.colorCode,
    role: seed.role,
    school: seed.school,
    yearClass: seed.yearClass,
    firstPerson: seed.firstPerson,
    firstPersonAlt: seed.firstPersonAlt,
    secondPerson: seed.secondPerson,
    catchphrases: seed.catchphrases,
    speakingStyle: seed.speakingStyle,
    honorifics: seed.honorifics,
    voiceSample: seed.voiceSample,
  };
}

/** All 45 canonical character profiles (ids 1..40 + Ave Mujica 337..341). */
export const CHARACTER_PROFILES: readonly CharacterProfile[] =
  CHARACTER_SEEDS.map(toCharacterProfile);

const CHARACTER_BY_ID: ReadonlyMap<number, CharacterProfile> = new Map(
  CHARACTER_PROFILES.map((profile) => [profile.id, profile]),
);

function normalizeNameKey(value: string): string {
  return value.toLowerCase().replace(/[\s\u3000'’・、。,.!?？()（）/／]/g, '');
}

const CHARACTER_BY_NAME: ReadonlyMap<string, CharacterProfile> = (() => {
  const map = new Map<string, CharacterProfile>();
  // Full canonical names always win.
  for (const profile of CHARACTER_PROFILES) {
    for (const candidate of [profile.name.cn, profile.name.jp, profile.name.en]) {
      const key = normalizeNameKey(candidate);
      if (key.length > 0) map.set(key, profile);
    }
    // Ave Mujica EN names carry `(Doloris)` etc. — also index the plain name & stage name.
    const plainEn = profile.name.en.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    if (plainEn !== profile.name.en) {
      const key = normalizeNameKey(plainEn);
      if (key.length > 0 && !map.has(key)) map.set(key, profile);
    }
    const stageMatch = /\(([^)]+)\)/.exec(profile.name.en);
    if (stageMatch?.[1]) {
      const key = normalizeNameKey(stageMatch[1]);
      if (key.length > 0 && !map.has(key)) map.set(key, profile);
    }
  }
  // Unique short given-name aliases (`灯`, `祥子`, `爱音`, `ともり`, `Tomori`, ...).
  const aliasCounts = new Map<string, number>();
  const aliasCandidates: Array<[string, CharacterProfile]> = [];
  for (const profile of CHARACTER_PROFILES) {
    const parts: string[] = [];
    const cnParts = profile.name.cn.trim().split(/\s+/);
    if (cnParts.length >= 2 && cnParts[cnParts.length - 1])
      parts.push(cnParts[cnParts.length - 1]!);
    const jpParts = profile.name.jp.trim().split(/[\s\u3000]+/);
    if (jpParts.length >= 2 && jpParts[jpParts.length - 1])
      parts.push(jpParts[jpParts.length - 1]!);
    const enPlain = profile.name.en.replace(/\s*\([^)]*\)\s*/g, '').trim();
    const enParts = enPlain.split(/\s+/);
    if (enParts.length >= 2 && enParts[0]) parts.push(enParts[0]);
    const seenForProfile = new Set<string>();
    for (const part of parts) {
      const key = normalizeNameKey(part);
      if (key.length === 0 || map.has(key) || seenForProfile.has(key)) continue;
      seenForProfile.add(key);
      aliasCandidates.push([key, profile]);
      aliasCounts.set(key, (aliasCounts.get(key) ?? 0) + 1);
    }
  }
  for (const [key, profile] of aliasCandidates) {
    if (aliasCounts.get(key) === 1 && !map.has(key)) {
      map.set(key, profile);
    }
  }
  return map;
})();

/** All valid character ids in canonical order. */
export const ALL_CHARACTER_IDS: readonly number[] = CHARACTER_PROFILES.map((profile) => profile.id);

/** Look up a character profile by canonical Bestdori id. */
export function getCharacterProfile(characterId: number): CharacterProfile | undefined {
  return CHARACTER_BY_ID.get(characterId);
}

/**
 * Find a character by any of its CN/JP/EN names (case- and
 * punctuation-insensitive). Returns `undefined` when nothing matches.
 */
export function findCharacterByName(name: string): CharacterProfile | undefined {
  const normalized = normalizeNameKey(name);
  if (normalized.length === 0) {
    return undefined;
  }
  return CHARACTER_BY_NAME.get(normalized);
}

/** List all characters belonging to a band (canonical order), by `bandId`. */
export function listCharactersByBand(bandId: number): readonly CharacterProfile[] {
  return CHARACTER_PROFILES.filter((profile) => profile.bandId === bandId);
}
