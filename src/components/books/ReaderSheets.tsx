/**
 * Apple Books-style Look Up (Dictionary) and Urdu Translation sheets for BookReader.
 * - Look Up: shows pronunciation, part of speech, definitions, examples, and synonyms.
 * - Translate: translates strictly into Urdu (اردو), enforcing a 50-word limit per request.
 */
import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { BookText, Check, Copy, Languages, Loader2, RotateCcw, Volume2, X } from 'lucide-react';
import { MAX_TRANSLATE_WORDS, countWords } from '../../lib/books/textTools.ts';

export interface LookupEntry {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  source?: 'dictionary' | 'ai';
  meanings: Array<{
    partOfSpeech: string;
    definitions: Array<{
      definition: string;
      example?: string;
      synonyms?: string[];
    }>;
  }>;
}

interface LookupSheetProps {
  word: string;
  dark: boolean;
  onClose: () => void;
  onTranslateWord: (word: string) => void;
}

export function ReaderLookupSheet({ word, dark, onClose, onTranslateWord }: LookupSheetProps) {
  const [loading, setLoading] = useState(true);
  const [entry, setEntry] = useState<LookupEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setEntry(null);

    void (async () => {
      try {
        const res = await fetch('/api/lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ word }),
          signal: controller.signal,
        });
        const data = (await res.json()) as LookupEntry & { error?: string };
        if (!res.ok) {
          throw new Error(data.error || `No definition found for “${word}”.`);
        }
        setEntry(data);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Could not look up this word.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [word, attempt]);

  const playAudio = () => {
    if (!entry?.audioUrl) return;
    try {
      const a = new Audio(entry.audioUrl);
      void a.play();
    } catch {
      // ignore playback failure
    }
  };

  return (
    <motion.div
      className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ background: 'rgba(0,0,0,0.38)' }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
    >
      <motion.div
        role="dialog"
        aria-label={`Look up ${word}`}
        className="w-full sm:max-w-[480px] max-h-[82dvh] flex flex-col rounded-t-[28px] sm:rounded-[28px] overflow-hidden shadow-2xl border"
        style={{
          background: dark ? 'rgba(20, 22, 28, 0.98)' : 'rgba(255, 255, 255, 0.98)',
          color: dark ? '#f5f7fb' : '#0b1220',
          borderColor: dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)',
          backdropFilter: 'blur(24px)',
          WebkitBackdropFilter: 'blur(24px)',
        }}
        initial={{ y: 48, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 48, opacity: 0 }}
        transition={{ type: 'spring', stiffness: 460, damping: 36 }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b"
          style={{ borderColor: dark ? 'rgba(255,255,255,0.1)' : 'rgba(15,23,42,0.08)' }}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider opacity-60 mb-1">
              <BookText className="w-3.5 h-3.5" />
              Dictionary · Look Up
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-[24px] font-bold leading-tight break-words" style={{ fontFamily: 'ui-serif, Georgia, serif' }}>
                {entry?.word || word}
              </h2>
              {entry?.phonetic && (
                <span className="text-[14px] opacity-60 font-medium">{entry.phonetic}</span>
              )}
              {entry?.audioUrl && (
                <button
                  type="button"
                  onClick={playAudio}
                  aria-label="Pronounce word"
                  className="pb-press w-7 h-7 rounded-full inline-flex items-center justify-center cursor-pointer"
                  style={{ background: dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.08)' }}
                >
                  <Volume2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
          <button
            type="button"
            aria-label="Close dictionary"
            onClick={onClose}
            className="pb-press w-9 h-9 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer"
            style={{ background: dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.08)' }}
          >
            <X className="w-[18px] h-[18px]" strokeWidth={2.4} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 overscroll-contain">
          {loading ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2 opacity-65">
              <Loader2 className="w-6 h-6 animate-spin" />
              <p className="text-[13px]">Looking up “{word}”…</p>
            </div>
          ) : error ? (
            <div className="py-8 text-center space-y-3">
              <p className="text-[14px] opacity-75">{error}</p>
              <button
                type="button"
                onClick={() => setAttempt((a) => a + 1)}
                className="pb-press h-9 px-4 rounded-full text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                style={{ background: dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.08)' }}
              >
                <RotateCcw className="w-3.5 h-3.5" /> Try again
              </button>
            </div>
          ) : entry ? (
            entry.meanings.map((m, idx) => (
              <div key={`${m.partOfSpeech}-${idx}`} className="space-y-2.5">
                <p
                  className="text-[12px] font-bold uppercase tracking-wider"
                  style={{ color: '#0a84ff' }}
                >
                  {m.partOfSpeech}
                </p>
                <ol className="space-y-3">
                  {m.definitions.map((d, di) => (
                    <li key={di} className="text-[15px] leading-relaxed flex gap-2.5">
                      <span className="text-[13px] font-semibold opacity-45 pt-0.5 tabular-nums shrink-0">
                        {di + 1}.
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <p>{d.definition}</p>
                        {d.example && (
                          <p className="text-[13.5px] italic opacity-65">“{d.example}”</p>
                        )}
                        {d.synonyms && d.synonyms.length > 0 && (
                          <p className="text-[12px] opacity-60">
                            <span className="font-semibold not-italic">Synonyms:</span>{' '}
                            {d.synonyms.join(', ')}
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            ))
          ) : null}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-2"
          style={{ borderColor: dark ? 'rgba(255,255,255,0.1)' : 'rgba(15,23,42,0.08)' }}
        >
          <span className="text-[11px] opacity-50">
            {entry?.source === 'ai' ? 'AI Dictionary' : 'English Dictionary'}
          </span>
          <button
            type="button"
            onClick={() => onTranslateWord(entry?.word || word)}
            className="pb-press h-9 px-3.5 rounded-full bg-[#0a84ff] text-white text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Languages className="w-4 h-4" />
            Translate to Urdu
          </button>
        </div>
      </motion.div>
    </motion.div>
  );
}

interface TranslateSheetProps {
  text: string;
  dark: boolean;
  onClose: () => void;
  onCopied: () => void;
}

export function ReaderTranslateSheet({ text, dark, onClose, onCopied }: TranslateSheetProps) {
  const words = countWords(text);
  const tooLong = words > MAX_TRANSLATE_WORDS;
  const [loading, setLoading] = useState(!tooLong && words > 0);
  const [translation, setTranslation] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (tooLong || words === 0) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setTranslation('');

    void (async () => {
      try {
        const res = await fetch('/api/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: controller.signal,
        });
        const data = (await res.json()) as { translation?: string; error?: string };
        if (!res.ok || !data.translation) {
          throw new Error(data.error || 'Could not translate this text right now.');
        }
        setTranslation(data.translation);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Translation failed.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [text, tooLong, words, attempt]);

  const copyUrdu = async () => {
    if (!translation) return;
    try {
      await navigator.clipboard.writeText(translation);
      setCopied(true);
      onCopied();
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <motion.div
      className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ background: 'rgba(0,0,0,0.38)' }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
    >
      <motion.div
        role="dialog"
        aria-label="Urdu Translation"
        className="w-full sm:max-w-[500px] max-h-[84dvh] flex flex-col rounded-t-[28px] sm:rounded-[28px] overflow-hidden shadow-2xl border"
        style={{
          background: dark ? 'rgba(20, 22, 28, 0.98)' : 'rgba(255, 255, 255, 0.98)',
          color: dark ? '#f5f7fb' : '#0b1220',
          borderColor: dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)',
          backdropFilter: 'blur(24px)',
          WebkitBackdropFilter: 'blur(24px)',
        }}
        initial={{ y: 48, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 48, opacity: 0 }}
        transition={{ type: 'spring', stiffness: 460, damping: 36 }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between gap-3 px-5 pt-4 pb-3 border-b"
          style={{ borderColor: dark ? 'rgba(255,255,255,0.1)' : 'rgba(15,23,42,0.08)' }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider opacity-60">
              <Languages className="w-3.5 h-3.5" />
              Translate to Urdu
            </div>
            <p className="text-[12px] mt-0.5 tabular-nums" style={{ color: tooLong ? '#FF453A' : undefined, opacity: tooLong ? 1 : 0.65 }}>
              {words} / {MAX_TRANSLATE_WORDS} words
            </p>
          </div>
          <button
            type="button"
            aria-label="Close translation"
            onClick={onClose}
            className="pb-press w-9 h-9 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer"
            style={{ background: dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.08)' }}
          >
            <X className="w-[18px] h-[18px]" strokeWidth={2.4} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 overscroll-contain">
          <div
            className="rounded-2xl p-3.5 text-[13.5px] leading-relaxed"
            style={{ background: dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)' }}
          >
            <p className="text-[11px] font-semibold uppercase tracking-wide opacity-50 mb-1">Original</p>
            <p className="opacity-85 line-clamp-4">{text}</p>
          </div>

          {tooLong ? (
            <div
              role="alert"
              className="rounded-2xl p-4 text-[14px] leading-relaxed border"
              style={{
                background: dark ? 'rgba(255, 69, 58, 0.12)' : 'rgba(255, 69, 58, 0.08)',
                borderColor: 'rgba(255, 69, 58, 0.35)',
                color: dark ? '#ff8b83' : '#c0261d',
              }}
            >
              You selected <b>{words} words</b>. Translation supports up to <b>{MAX_TRANSLATE_WORDS} words</b> at a time. Please select a shorter passage.
            </div>
          ) : loading ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2 opacity-65">
              <Loader2 className="w-6 h-6 animate-spin" />
              <p className="text-[13px]">Translating into Urdu…</p>
            </div>
          ) : error ? (
            <div className="py-6 text-center space-y-3">
              <p className="text-[14px]" style={{ color: '#FF453A' }}>{error}</p>
              <button
                type="button"
                onClick={() => setAttempt((a) => a + 1)}
                className="pb-press h-9 px-4 rounded-full text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                style={{ background: dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.08)' }}
              >
                <RotateCcw className="w-3.5 h-3.5" /> Try again
              </button>
            </div>
          ) : translation ? (
            <div
              className="rounded-2xl p-4"
              style={{ background: dark ? 'rgba(10, 132, 255, 0.12)' : 'rgba(10, 132, 255, 0.07)' }}
            >
              <p className="text-[11px] font-semibold uppercase tracking-wide opacity-55 mb-2">Urdu (اردو)</p>
              <p
                dir="rtl"
                lang="ur"
                className="text-[20px] sm:text-[21px] text-right whitespace-pre-wrap"
                style={{
                  fontFamily: "'Noto Nastaliq Urdu', 'Noto Naskh Arabic', serif",
                  lineHeight: 2.35,
                }}
              >
                {translation}
              </p>
            </div>
          ) : null}
        </div>

        {/* Footer */}
        {!tooLong && translation && (
          <div
            className="px-5 py-3 border-t flex items-center justify-end"
            style={{ borderColor: dark ? 'rgba(255,255,255,0.1)' : 'rgba(15,23,42,0.08)' }}
          >
            <button
              type="button"
              onClick={() => void copyUrdu()}
              className="pb-press h-9 px-4 rounded-full bg-[#0a84ff] text-white text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied ? 'Copied' : 'Copy Urdu'}
            </button>
          </div>
        )}
      </motion.div>
    </motion.div>
  );
}
