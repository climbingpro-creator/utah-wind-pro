import { useCallback, useEffect, useState } from 'react';
import { Loader, Phone, Share2, Trash2 } from 'lucide-react';
import { apiUrl, isNativeApp } from '@utahwind/weather';

const STATE_LABEL = {
  ready: 'Agreed to texts',
  invited: 'Invited, waiting for them to agree',
  expired: 'Invitation expired',
  opted_out: "Opted out, so your alerts don't reach them. Invite them again if they want back in.",
};
const inputClass = 'w-full px-3 py-2.5 rounded-lg text-sm border outline-none bg-[var(--bg-card)] border-[var(--border-color)] text-[var(--text-primary)] focus:border-sky-500';
const buttonClass = 'px-3 py-2.5 rounded-lg text-sm font-bold bg-sky-500 text-white hover:bg-sky-600 disabled:opacity-50 disabled:cursor-not-allowed';

export default function EmergencyContacts({ token }) {
  const [data, setData] = useState(null);
  const [name, setName] = useState('');
  const [link, setLink] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const ask = useCallback(async (action, fields) => {
    const resp = await fetch(apiUrl('/api/emergency-contacts'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, ...fields }),
    });
    const body = await resp.json();
    if (!resp.ok) throw new Error(body.error);
    return body;
  }, [token]);

  const load = useCallback(async () => {
    const next = await ask('list');
    setData(next);
    setName(next.rider_name || '');
  }, [ask]);

  useEffect(() => {
    load().catch(() => setMessage("Couldn't load your emergency contacts. Close this and try again."));
  }, [load]);

  const run = async (task) => {
    setBusy(true);
    setMessage(null);
    try {
      await task();
    } catch (err) {
      setMessage(err.message || 'Something went wrong. Please try again.');
    }
    setBusy(false);
  };

  const saveName = () => run(async () => {
    await ask('name', { name });
    await load();
    setMessage('Name saved.');
  });

  const createInvite = () => run(async () => {
    const { token: inviteToken } = await ask('invite');
    const site = isNativeApp() ? 'https://liftforecast.com' : window.location.origin;
    setLink(`${site}/emergency-contact.html#${inviteToken}`);
    await load();
  });

  const share = async () => {
    const text = `Will you be my emergency contact when I'm out riding? Open this to agree to texts: ${link}`;
    try {
      if (navigator.share) {
        await navigator.share({ text });
      } else {
        await navigator.clipboard.writeText(text);
        setMessage('Copied. Paste it into a message to your contact.');
      }
    } catch (err) {
      if (err.name !== 'AbortError') setMessage('Select the link and copy it.');
    }
  };

  const remove = (contact) => run(async () => {
    await ask('remove', { id: contact.id });
    setLink(null);
    await load();
  });

  const contacts = data?.contacts || [];
  const joined = contacts.filter((c) => c.state !== 'opted_out').length;
  const ready = contacts.filter((c) => c.state === 'ready').length;

  return (
    <section aria-label="Emergency contacts" className="space-y-3 pt-5 border-t border-[var(--border-color)]">
      <div>
        <h3 className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">Emergency Contacts</h3>
        <p className="text-xs text-[var(--text-secondary)] mt-1">
          We text them your name and location when you send an alert from your watch. They have to agree first. This is not a 911 service.
        </p>
      </div>

      {!data && !message && <Loader className="w-4 h-4 animate-spin text-[var(--text-tertiary)]" aria-label="Loading contacts" />}

      {data && (
        <>
          {!data.texting_ready && (
            <p className="text-xs font-semibold text-red-500">Text messages aren&apos;t set up yet. Alerts won&apos;t reach anyone. Call 911 in an emergency.</p>
          )}
          {data.texting_ready && ready === 0 && (
            <p className="text-xs font-semibold text-red-500">None of your contacts can get your alerts yet, so your watch can&apos;t send alerts.</p>
          )}

          <div>
            <label htmlFor="rider-name" className="text-[11px] text-[var(--text-tertiary)] block mb-1">Your name, as your contacts know you</label>
            <div className="flex gap-2">
              <input id="rider-name" value={name} maxLength={40} autoComplete="name" onChange={(e) => setName(e.target.value)} className={inputClass} />
              <button onClick={saveName} disabled={busy || !name.trim() || name === data.rider_name} className={buttonClass}>Save</button>
            </div>
          </div>

          {link ? (
            <div className="space-y-2">
              <label htmlFor="invite-link" className="text-[11px] text-[var(--text-tertiary)] block">Send this link to one person. It works once and expires in 7 days.</label>
              <input id="invite-link" readOnly value={link} onFocus={(e) => e.target.select()} className={inputClass} />
              <button onClick={share} className={`${buttonClass} w-full flex items-center justify-center gap-2`}><Share2 className="w-4 h-4" />Share link</button>
              <button onClick={() => setLink(null)} className="w-full py-1 text-xs text-[var(--text-tertiary)]">Done</button>
            </div>
          ) : joined < 3 && (
            <button onClick={createInvite} disabled={busy || !data.rider_name || !data.texting_ready} className={`${buttonClass} w-full`}>Invite a contact</button>
          )}

          {contacts.map((c) => (
            <div key={c.id} className="flex items-center justify-between p-3 rounded-lg border border-[var(--border-color)]">
              <div className="flex items-center gap-2">
                <Phone className={`w-4 h-4 shrink-0 ${c.state === 'ready' ? 'text-emerald-500' : 'text-amber-500'}`} />
                <div>
                  <p className="text-sm font-semibold text-[var(--text-primary)]">{c.name ? `${c.name}, number ending ${c.phone_end}` : 'New contact'}</p>
                  <p className="text-[11px] text-[var(--text-tertiary)]">{STATE_LABEL[c.state]}</p>
                </div>
              </div>
              <button onClick={() => remove(c)} disabled={busy} aria-label={`Remove ${c.name || 'invitation'}`} className="p-2 rounded-lg text-[var(--text-tertiary)] hover:text-red-500">
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ))}
        </>
      )}

      {message && <p role="status" className="text-xs font-semibold text-[var(--text-primary)]">{message}</p>}
    </section>
  );
}
