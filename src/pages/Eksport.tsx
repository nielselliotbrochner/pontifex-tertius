import { useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAsync } from '../lib/useAsync';
import { fetchAll } from '../lib/fetchAll';
import { Err } from '../lib/ui';

type Lbl = { id: string; name: string; code: string };
type Src = { key: string; title: string; hint: string; count: number; file: string; ids: () => Promise<string[]> };
type Ov = { contact_id: string; first_name: string; middle_name: string | null; last_name: string | null; email: string | null; company_name: string | null; title: string | null };
type Rel = { contact_id: string; notes: string | null; acquaintance: { name: string } | null };
type Part = { contact_id: string; note: string | null; activity: { occurred_on: string; title: string | null; location: string | null; body: string | null; type: { name: string } | null } | null };

const chunks = <T,>(a: T[], n = 60) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const slug = (s: string) => s.toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const CELL_MAX = 32000;

async function build(ids: string[]) {
  const ov: Ov[] = []; const rel: Rel[] = []; const part: Part[] = [];
  for (const c of chunks(ids)) {
    const [a, b, d] = await Promise.all([
      supabase.from('v_contact_overview').select('contact_id,first_name,middle_name,last_name,email,company_name,title').in('contact_id', c).limit(5000),
      supabase.from('contact_relation').select('contact_id,notes,acquaintance:acquaintance(name)').in('contact_id', c).limit(5000),
      supabase.from('activity_participant').select('contact_id,note,activity:activity(occurred_on,title,location,body,type:activity_type(name))').in('contact_id', c).limit(10000),
    ]);
    for (const r of [a, b, d]) if (r.error) throw new Error(r.error.message);
    ov.push(...(a.data as unknown as Ov[])); rel.push(...(b.data as unknown as Rel[])); part.push(...(d.data as unknown as Part[]));
  }
  const first = new Map<string, Ov>(); ov.forEach((o) => { if (!first.has(o.contact_id)) first.set(o.contact_id, o); });
  const relBy = new Map(rel.map((r) => [r.contact_id, r]));
  const actBy = new Map<string, Part[]>(); part.forEach((p) => { if (p.activity) actBy.set(p.contact_id, [...(actBy.get(p.contact_id) ?? []), p]); });
  const rows = ids.filter((i) => first.has(i)).map((i) => {
    const o = first.get(i)!; const r = relBy.get(i);
    const acts = (actBy.get(i) ?? []).sort((x, y) => (y.activity!.occurred_on ?? '').localeCompare(x.activity!.occurred_on ?? ''));
    let text = acts.map((p) => {
      const a = p.activity!;
      const head = [a.occurred_on, a.type?.name, a.title, a.location].filter(Boolean).join(' · ');
      const extra = [a.body?.trim(), p.note?.trim() && `Note om personen: ${p.note.trim()}`].filter(Boolean).join('\n');
      return extra ? `${head}\n${extra}` : head;
    }).join('\n\n');
    if (text.length > CELL_MAX) text = text.slice(0, CELL_MAX) + '\n… (afkortet)';
    return [o.first_name, o.middle_name ?? '', o.last_name ?? '', o.email ?? '', o.company_name ?? '', o.title ?? '', r?.acquaintance?.name ?? '', r?.notes ?? '', text];
  });
  rows.sort((a, b) => String(a[2]).localeCompare(String(b[2]), 'da') || String(a[0]).localeCompare(String(b[0]), 'da'));
  return rows;
}

async function download(rows: string[][], sheet: string, file: string) {
  const writeExcelFile = (await import('write-excel-file/browser')).default;
  const heads = ['Fornavn', 'Mellemnavn', 'Efternavn', 'Email-adresse', 'Virksomhed (nuværende, primær)', 'Rolle i primær virksomhed', 'Kendskabsniveau', 'Note', 'Al aktivitet med personen'];
  const data = [
    heads.map((h) => ({ value: h, fontWeight: 'bold' as const, alignVertical: 'top' as const })),
    ...rows.map((r) => r.map((v, i) => ({ type: String, value: v, alignVertical: 'top' as const, wrap: i >= 4 }))),
  ];
  const blob = await writeExcelFile(data, { sheet: sheet.slice(0, 31).replace(/[\\/?*[\]:]/g, ' '), columns: [16, 14, 20, 30, 30, 30, 16, 40, 90].map((width) => ({ width })), stickyRowsCount: 1 }).toBlob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = file; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export default function Eksport() {
  const { data, error } = useAsync(async (): Promise<Src[]> => {
    const [l, cl, pod] = await Promise.all([
      supabase.from('label').select('id,name,code').eq('active', true).order('sort_order'),
      fetchAll<{ contact_id: string; label_id: string }>((f, t) => supabase.from('contact_label').select('contact_id,label_id').order('contact_id').range(f, t)),
      fetchAll<{ contact_id: string }>((f, t) => supabase.from('contact_relation').select('contact_id').eq('podcast_relevant', true).order('contact_id').range(f, t)),
    ]);
    if (l.error) throw l.error;
    const labels = (l.data ?? []) as Lbl[];
    const src: Src[] = labels.map((x) => {
      const ids = [...new Set(cl.filter((c) => c.label_id === x.id).map((c) => c.contact_id))];
      return { key: x.id, title: x.name, hint: 'Alle personer med denne label.', count: ids.length, file: 'pontifex-' + slug(x.name), ids: async () => ids };
    });
    const pids = [...new Set(pod.map((p) => p.contact_id))];
    src.push({ key: 'podcast', title: 'Podcast', hint: 'Alle personer markeret som podcast-relevante.', count: pids.length, file: 'pontifex-podcast', ids: async () => pids });
    return src;
  }, [], 'export-sources');
  const [busy, setBusy] = useState<string | null>(null); const [msg, setMsg] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);

  async function run(s: Src) {
    setBusy(s.key); setMsg(null); setOk(null);
    try {
      const rows = await build(await s.ids());
      if (!rows.length) { setMsg('Ingen personer at eksportere.'); return; }
      await download(rows, s.title, `${s.file}-${new Date().toISOString().slice(0, 10)}.xlsx`);
      setOk(`${rows.length} personer eksporteret fra ${s.title}.`);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Eksporten fejlede.'); }
    finally { setBusy(null); }
  }
  return (
    <>
      <h1>Eksport</h1>
      <p className="sub">Hent data som Excel (.xlsx). Hver række i regnearket er én person.</p>
      <h2>Personer fra label</h2>
      <p className="mute" style={{ marginTop: 0 }}>Kolonner: Fornavn, Mellemnavn, Efternavn, Email, Virksomhed (nuværende, primær), Rolle, Kendskabsniveau, Note og al aktivitet med personen.</p>
      <Err msg={error ?? msg} />
      {ok && <p>{ok}</p>}
      <table>
        <thead><tr><th>Udtræk</th><th className="hide-s">Indhold</th><th>Personer</th><th /></tr></thead>
        <tbody>{(data ?? []).map((s) => (
          <tr key={s.key}>
            <td>{s.title}</td><td className="hide-s mute">{s.hint}</td><td>{s.count}</td>
            <td><button className="btn sm" disabled={!!busy || s.count === 0} onClick={() => run(s)}>{busy === s.key ? 'Henter' : 'Hent Excel'}</button></td>
          </tr>))}</tbody>
      </table>
    </>
  );
}
