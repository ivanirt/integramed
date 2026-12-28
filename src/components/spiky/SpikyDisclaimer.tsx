export function SpikyDisclaimer({ es, en }: { es: string; en: string }) {
  return (
    <aside role="note" className="border border-[#EADBCE] bg-[#FAF7F2] px-4 py-3 text-sm leading-relaxed">
      <p className="text-xs uppercase tracking-wide text-[#6D5E52]">Aviso · Notice</p>
      <p className="mt-1 text-[#241B16]">{es}</p>
      <p className="mt-2 text-[#6D5E52]">{en}</p>
    </aside>
  );
}
