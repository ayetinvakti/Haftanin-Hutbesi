// Diyanet hutbe listesini e-Devlet sayfasından okuyup hutbe/hutbeler.json dosyasını günceller.
// GitHub Actions içinde çalışır (Node 20+, poppler-utils / pdftotext gerekir).
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile);

const DATA_PATH = process.env.DATA_PATH || 'hutbe/hutbeler.json';
const BASE = 'https://turkiye.gov.tr/diyanet-isleri-cuma-ve-bayram-hutbeleri';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; AyetinVaktiBot/1.0; +https://ayetinvakti.github.io/)' };

// Geçici ağ hatalarında (ECONNRESET, zaman aşımı, 5xx, 429) bekleyerek yeniden dener.
// Kalıcı hatalarda (404 gibi) beklemeden hata verir; son denemede de olmazsa hata atar.
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function fetchRetry(url, opts = {}, { deneme = 4, bekle = 3000, zamanAsimi = 30000 } = {}) {
    let sonHata;
    for (let i = 1; i <= deneme; i++) {
        try {
            const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(zamanAsimi) });
            if (res.status >= 500 || res.status === 429) throw new Error(`HTTP ${res.status}`);
            return res;
        } catch (e) {
            sonHata = e;
            const neden = e.cause?.code || e.message;
            if (i < deneme) {
                console.warn(`Bağlantı hatası (${neden}); ${i}/${deneme}. deneme, ${bekle * i / 1000} sn sonra tekrar...`);
                await sleep(bekle * i);
            }
        }
    }
    throw sonHata;
}

export function decodeEntities(s) {
    return String(s)
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
        .replace(/&amp;/g, '&');
}
const stripTags = (s) => decodeEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// e-Devlet tablosundan { id, baslik, siraNo, ses } satırları çıkarır
export function parseList(html) {
    const rows = html.split(/<tr[\s>]/i).slice(1);
    const out = [];
    for (const row of rows) {
        const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
        if (tds.length < 2) continue;
        const d = /(\d{2})\.(\d{2})\.(\d{4})/.exec(stripTags(tds[0]));
        if (!d) continue;
        const sira = /siraNo=(\d+)/.exec(row);
        const sesHref = tds[4] ? /href="([^"]+)"/i.exec(tds[4]) : null;
        out.push({
            id: `${d[3]}-${d[2]}-${d[1]}`,
            baslik: stripTags(tds[1]),
            siraNo: sira ? Number(sira[1]) : null,
            ses: sesHref ? decodeEntities(sesHref[1]).replace(/^http:\/\//i, 'https://') : null
        });
    }
    return out;
}

const TEXT_VERSION = 3; // Ayrıştırma yöntemi değişince artır: eski metinler yeniden çekilir
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const HEADING = /^[A-ZÇĞİÖŞÜÂÎÛ][^.?;:,“”"]{2,48}!$/;

// ---- Arapça yardımcıları ----
const AR_HARAKE = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;   // ünlü/okunuş işaretleri
const arHarfler = (s) => s.replace(/[^\p{L}]/gu, '');
const arOrani = (s) => {
    const h = arHarfler(s);
    if (!h.length) return 0;
    return (h.match(new RegExp(ARABIC.source, 'g')) || []).length / h.length;
};
const arapcaSatir = (l) => arOrani(l) > 0.6;

// Arapça satırların PDF'ten hangi sırayla çıktığını istatistikle anlar (metin üretmez, yalnızca sıra denetler).
// Doğru (mantıksal) sırada kelimeler çoğunlukla "ال" ile başlar; ters (görsel) sırada "لا" ile biter.
// Dönüş: 'duzgun' | 'ters' | 'belirsiz'
export function arapcaSirasi(satirlar) {
    let basla = 0, biter = 0;
    for (const l of satirlar) {
        const kelimeler = l.normalize('NFKC').replace(AR_HARAKE, '').split(/\s+/);
        for (const k of kelimeler) {
            const t = k.replace(/[^\u0621-\u064A]/g, '');
            if (t.length < 3) continue;
            if (t.startsWith('ال')) basla++;
            if (t.endsWith('لا')) biter++;
        }
    }
    if (basla + biter < 3) return 'belirsiz';
    if (basla >= biter * 2) return 'duzgun';
    if (biter >= basla * 2) return 'ters';
    return 'belirsiz';
}
const satiriTersCevir = (l) => Array.from(l).reverse().join('');

// PDF'ten gelen Arapça metin güvenilir değil: harfler ters, hareke işaretleri yerinden kaymış, her harf yön-denetim karakterine sarılı.
// Doğruluk kuralı gereği yalnızca besmele sembolü (﷽) alınır; Arapça ayet/hadis satırları yayına alınmaz.
const BESMELE = '\uFDFD';
const YON_KARAKTERI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;
const ARAPCA_VAR = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ARAPCA_TUMU = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const latinHarf = (s) => (s.match(/[A-Za-zÇĞİÖŞÜÂÎÛçğıöşüâîû]/g) || []).length;
// Bir satırı güvenli biçime çevirir; dizi döner, [] = satır atıldı.
function arapcaSuz(satir) {
    const t = satir.replace(YON_KARAKTERI, '').trim();
    const yonVardi = t !== satir.trim();
    if (!ARAPCA_VAR.test(t) && !yonVardi) return [{ ar: false, t }];     // düz Türkçe satır
    if (t.replace(/\s+/g, '') === BESMELE) return [{ ar: true, t: BESMELE }];
    if (latinHarf(t) === 0) return [];                                    // saf Arapça / yalnız hareke satırı: at
    // Türkçe ile karışık satır: baştaki besmeleyi ayır, kalan Arapça harfleri (ﷺ ﷻ hariç) temizle
    const cikti = [];
    let r = t;
    if (r.startsWith(BESMELE)) { cikti.push({ ar: true, t: BESMELE }); r = r.slice(1).trim(); }
    const temiz = r.replace(ARAPCA_TUMU, (c) => (c === '\uFDFA' || c === '\uFDFB' ? c : '')).replace(/\s+/g, ' ').trim();
    if (temiz !== r) console.warn(`Karışık satırdaki Arapça kısım atıldı: ${r.slice(0, 40)}...`);
    if (temiz) cikti.push({ ar: false, t: temiz });
    return cikti;
}

// pdftotext -raw çıktısından gövde paragrafları, dipnot kaynakları ve Arapça var/yok bilgisini çıkarır.
// Arapça satırlar PDF'te yazıldığı gibi, kendi paragrafı olarak korunur; sırası güvenilir değilse yayına alınmaz.
export function extractBody(text, baslik) {
    const norm = (s) => s.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
    let lines = text.replace(/\r/g, '').replace(/\f/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
    lines = lines.filter(l => !/^[.:;,!?\-–—]+$/.test(l));

    // Arapça var mı (yalnızca bilgi); metnin kendisi yayına alınmaz, sadece besmele sembolü kalır
    const arapca = lines.some(l => ARABIC.test(l));
    const items = [];
    for (const l of lines) for (const it of arapcaSuz(l)) {
        if (it.ar && items.length && items[items.length - 1].ar) continue;   // ardışık besmeleyi tekle
        items.push(it);
    }
    lines = items.filter(i => i.ar || (!/^Tarih:\s*\d/.test(i.t) && !/^Din Hizmetleri Genel Müdürlüğü$/.test(i.t)));

    // Sondaki dipnotlar: tek başına rakam satırı + kaynak satırı ("1" / "Tirmizî, Birr, 15.")
    const kaynaklar = [];
    const son = (n) => lines[lines.length - n];
    while (lines.length >= 2 && !son(1).ar && !son(2).ar && /^\d{1,2}$/.test(son(2).t) && son(1).t.length < 120) {
        kaynaklar.unshift(son(1).t);
        lines.length -= 2;
    }
    // "1 Tirmizî, Birr, 15." biçimi
    while (lines.length && !son(1).ar && /^\d{1,2}\s+\S.{2,100}$/.test(son(1).t) && /\d\.?$/.test(son(1).t) && son(1).t.length < 100) {
        kaynaklar.unshift(lines.pop().t.replace(/^\d{1,2}\s+/, ''));
    }

    // Satırları paragraflara topla; "Aziz Müminler!" gibi hitap satırları kendi başına paragraf olur;
    // ardışık Arapça satırlar tek Arapça paragraf olur.
    const paras = [];
    let cur = [];
    let arCur = [];
    const flush = () => { if (cur.length) { paras.push(cur.join(' ')); cur = []; } };
    const flushAr = () => { if (arCur.length) { paras.push(arCur.join(' ')); arCur = []; } };
    for (const it of lines) {
        if (it.ar) { flush(); arCur.push(it.t); continue; }
        flushAr();
        let l = it.t;
        // metin içine yapışmış dipnot numaralarını temizle: değildir.”1 Evet → değildir.” Evet
        l = l.replace(/([”"])(\d{1,2})(?=\s|$)/g, '$1').replace(/([.!?;,])(\d{1,2})(?=\s+[A-Za-zÇĞİÖŞÜÂÎÛçğıöşüâîû“])/g, '$1');
        if (HEADING.test(l) && norm(l) !== norm(baslik)) { flush(); paras.push(l); continue; }
        if (norm(l) === norm(baslik)) continue;
        cur.push(l);
    }
    flush(); flushAr();

    return { paragraflar: paras.map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean), kaynaklar, arapca };
}

// ---- Kur'an ayetlerinin Arapçası (doğrulanmış kaynaktan) ----
// Hutbe PDF'inden Arapça alınmaz (bozuk geliyor). Bunun yerine Diyanet'in kaynakçasındaki açık ayet künyesinden
// (örn. "Haşr, 59/18.") sure:ayet numarası okunur ve Arapça metin Tanzil tabanlı alquran.cloud (Osmanî yazı) servisinden çekilir.
// Her ayet yalnızca servisin döndürdüğü sure/ayet numarası istenenle birebir tutuyorsa yayına alınır; aksi hâlde atlanır.
const AYET_API = 'https://api.alquran.cloud/v1/ayah';
const AYET_SURUM = 1;
export const AYET_KAYNAGI = 'Arapça ayet metni: Tanzil (alquran.cloud, Osmanî yazı)';
const KUR_KUNYE = /^([A-Za-zÂÎÛâîûÇĞİÖŞÜçğıöşü’'\-\s]+),\s*(\d{1,3})\/(\d{1,3}(?:\s*[-–,]\s*\d{1,3})*)\.?$/;

// Kaynakça satırından { kaynak, sure, ayetler:[...] } çıkarır; ayet künyesi değilse null (hadis kaynakları buraya girmez)
export function ayetKunyesi(satir) {
    const m = KUR_KUNYE.exec(satir.trim());
    if (!m) return null;
    const sure = Number(m[2]);
    if (sure < 1 || sure > 114) return null;
    const ayetler = [];
    for (const parca of m[3].split(',').map(x => x.trim())) {
        const ar = parca.split(/[-–]/).map(x => Number(x.trim()));
        if (ar.length === 1) ayetler.push(ar[0]);
        else if (ar.length === 2 && ar[1] > ar[0] && ar[1] - ar[0] <= 15) { for (let i = ar[0]; i <= ar[1]; i++) ayetler.push(i); }
        else return null;
    }
    if (!ayetler.length || ayetler.some(a => !(a >= 1 && a <= 286))) return null;
    return { kaynak: satir.trim().replace(/\.$/, ''), sure, ayetler };
}

const arSade = (t) => t.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '').replace(/\u0671/g, '\u0627');
const BESMELE_SADE = arSade('بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ');

// Tek ayet çeker ve doğrular; doğrulanamazsa null döner
export async function ayetGetir(sure, ayet, fetchFn = fetchRetry) {
    const res = await fetchFn(`${AYET_API}/${sure}:${ayet}/quran-uthmani`, { headers: HEADERS });
    if (!res.ok) return null;
    const j = await res.json();
    const d = j && j.data;
    if (!d || j.code !== 200 || typeof d.text !== 'string') return null;
    if (!d.surah || d.surah.number !== sure || d.numberInSurah !== ayet) return null;   // istenen ayet değilse yayına alma
    let t = d.text.trim();
    // Servis, 1. ayetlerin başına besmeleyi ekler (Fâtiha ve Tevbe hariç); yalnızca birebir tanınıyorsa ayıkla
    if (ayet === 1 && sure !== 1 && sure !== 9) {
        const kel = t.split(/\s+/);
        if (kel.length > 4 && arSade(kel.slice(0, 4).join(' ')) === BESMELE_SADE) t = kel.slice(4).join(' ');
        else return null;
    }
    if (!t || !ARABIC.test(t)) return null;
    return t;
}

// Hutbenin kaynakçasındaki tüm ayetleri doldurur; eksik kalan olursa hiçbirini kısmen yayına almaz (bir sonraki çalışmada tekrar dener)
export async function ayetleriDoldur(h, fetchFn = fetchRetry) {
    const kunyeler = (h.kaynaklar || []).map(ayetKunyesi).filter(Boolean);
    if (!kunyeler.length) { delete h.kuranAyetleri; delete h.ayetSurum; return; }
    const beklenen = kunyeler.reduce((n, k) => n + k.ayetler.length, 0);
    const mevcut = (h.kuranAyetleri || []).reduce((n, k) => n + k.ayetler.length, 0);
    if (h.ayetSurum === AYET_SURUM && mevcut === beklenen) return;
    const out = [];
    for (const k of kunyeler) {
        const ayetler = [];
        for (const no of k.ayetler) {
            const ar = await ayetGetir(k.sure, no, fetchFn);
            if (!ar) { console.warn(`Ayet doğrulanamadı: ${k.kaynak} (ayet ${no}); bu hutbenin ayetleri yayına alınmadı.`); return; }
            ayetler.push({ no, ar });
            await sleep(120);
        }
        out.push({ kaynak: k.kaynak, sure: k.sure, ayetler });
    }
    h.kuranAyetleri = out;
    h.ayetSurum = AYET_SURUM;
    console.log(`Ayetler alındı: ${h.id} (${beklenen} ayet)`);
}

async function fetchPdfText(siraNo, cookie, baslik) {
    const url = `${BASE}?hutbe=Indir&siraNo=${siraNo}&tur=pdf&sf=&download=1`;
    const res = await fetchRetry(url, { headers: { ...HEADERS, Cookie: cookie, Referer: BASE } });
    if (!res.ok) throw new Error(`PDF HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.slice(0, 4).toString() !== '%PDF') throw new Error('PDF değil (oturum/engel olabilir)');
    const tmp = path.join(tmpdir(), `hutbe-${siraNo}-${Date.now()}.pdf`);
    await writeFile(tmp, buf);
    try {
        const { stdout } = await run('pdftotext', ['-raw', '-enc', 'UTF-8', tmp, '-']);
        const body = extractBody(stdout, baslik);
        if (body.paragraflar.join(' ').length < 200) throw new Error('Metin çok kısa çıktı');
        return body;
    } finally {
        await unlink(tmp).catch(() => {});
    }
}

async function main() {
    let data = { guncelleme: null, kaynak: BASE, hutbeler: [] };
    try { data = JSON.parse(await readFile(DATA_PATH, 'utf8')); } catch { /* ilk çalıştırma */ }
    const before = JSON.stringify(data.hutbeler);

    const res = await fetchRetry(BASE, { headers: HEADERS });
    if (!res.ok) throw new Error(`Liste sayfası HTTP ${res.status}`);
    const cookie = (res.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
    const html = await res.text();
    const rows = parseList(html);
    if (rows.length === 0) {
        // Teşhis: sayfa gerçekten değişti mi, yoksa engel/bakım/yönlendirme sayfası mı geldi?
        const baslikEtiketi = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
        console.error(`TEŞHİS durum: HTTP ${res.status}, son adres: ${res.url}, uzunluk: ${html.length}`);
        console.error(`TEŞHİS <title>: ${baslikEtiketi ? stripTags(baslikEtiketi[1]) : '(yok)'}`);
        console.error(`TEŞHİS <tr>: ${(html.match(/<tr[\s>]/gi) || []).length}, <td>: ${(html.match(/<td[\s>]/gi) || []).length}, tarih deseni: ${(html.match(/\d{2}\.\d{2}\.\d{4}/g) || []).length}, siraNo: ${(html.match(/siraNo=/g) || []).length}`);
        console.error(`TEŞHİS metin (ilk 500 karakter): ${stripTags(html).slice(0, 500)}`);
        throw new Error('Listede hutbe bulunamadı; sayfa yapısı değişmiş olabilir.');
    }

    const map = new Map(data.hutbeler.map(h => [h.id, h]));
    for (const r of rows) {
        const h = map.get(r.id) || { id: r.id, tarih: r.id };
        h.baslik = r.baslik;
        if (r.ses) h.ses = r.ses;
        const eksik = !(h.metin && h.metin.length) || h.metinSurum !== TEXT_VERSION;
        if (eksik && r.siraNo !== null) {
            try {
                const body = await fetchPdfText(r.siraNo, cookie, r.baslik);
                h.metin = body.paragraflar;
                h.kaynaklar = body.kaynaklar;
                h.arapca = body.arapca;
                h.metinSurum = TEXT_VERSION;
                console.log(`Metin alındı: ${r.id} ${r.baslik}`);
            } catch (e) {
                console.warn(`Metin alınamadı (${r.id} ${r.baslik}): ${e.message}`);
            }
        }
        try { await ayetleriDoldur(h); } catch (e) { console.warn(`Ayetler alınamadı (${r.id}): ${e.message}`); }
        map.set(r.id, h);
    }

    data.hutbeler = [...map.values()].sort((a, b) => b.id.localeCompare(a.id));
    data.kaynak = BASE;
    data.ayetKaynagi = AYET_KAYNAGI;
    if (JSON.stringify(data.hutbeler) === before) {
        console.log('Değişiklik yok.');
        return;
    }
    data.guncelleme = new Date().toISOString();
    await mkdir(path.dirname(DATA_PATH), { recursive: true });
    await writeFile(DATA_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
    console.log(`Güncellendi: ${data.hutbeler.length} hutbe.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(e => { console.error(e); process.exit(1); });
}
