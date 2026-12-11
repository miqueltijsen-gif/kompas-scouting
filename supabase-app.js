(() => {
  const config = window.KOMPAS_SUPABASE || {};
  const message = document.getElementById('authMessage');
  const authForm = document.getElementById('authForm');
  const resetForm = document.getElementById('passwordResetForm');
  const forgotButton = document.getElementById('forgotPassword');
  const gate = document.getElementById('authGate');
  const appShell = document.getElementById('appShell');
  if (!config.url || !config.publishableKey || !window.supabase?.createClient) {
    message.textContent = 'De Supabase-verbinding is niet ingesteld. Controleer de projectconfiguratie en laad de app opnieuw.';
    return;
  }
  const client = window.supabase.createClient(config.url, config.publishableKey);
  let cloudReady = false;
  let suppressSave = false;
  let syncing = false;
  let refreshBusy = false;
  let saveTimer = null;
  let knownMemberIds = new Set();
  let knownMeetingIds = new Set();
  const localSave = save;
  save = function () {
    localSave();
    if (!cloudReady || suppressSave) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => syncRemote(), 600);
  };
  function displayMessage(text) { message.textContent = text; }
  function errText(err) { return err?.message || String(err); }
  async function getRemote() {
    const [m, p, a] = await Promise.all([
      client.from('scout_members').select('id,name,active,group_name').order('name'),
      client.from('scout_meetings').select('id,meeting_date,title,start_time,location,kind,description').order('meeting_date'),
      client.from('scout_attendance').select('meeting_id,member_id,status,present')
    ]);
    if (m.error || p.error || a.error) throw m.error || p.error || a.error;
    return { members: m.data || [], programs: p.data || [], attendance: a.data || [] };
  }
  function applyRemote(data) {
    members = data.members.map(m => ({ id: m.id, name: m.name, group: m.group_name || 'Welpen', status: 'onbekend' }));
    programs = data.programs.map(p => ({ id: p.id, title: p.title || 'Opkomst', date: p.meeting_date, time: String(p.start_time || '14:00').slice(0,5), location: p.location || '', kind: p.kind || 'Spel', description: p.description || '' }));
    attendances = {};
    const dates = Object.fromEntries(programs.map(p => [p.id, p.date]));
    for (const a of data.attendance) {
      const date = dates[a.meeting_id];
      if (!date) continue;
      if (!attendances[date]) attendances[date] = {};
      attendances[date][a.member_id] = a.status || (a.present ? 'aanwezig' : 'onbekend');
    }
    const next = programs.filter(p => p.date >= iso(today)).sort((a,b) => a.date.localeCompare(b.date))[0];
    attendanceDate = next?.date || programs[0]?.date || iso(today);
    knownMemberIds = new Set(members.map(m => m.id));
    knownMeetingIds = new Set(programs.map(p => p.id));
  }
  async function syncRemote() {
    if (!cloudReady || syncing) return;
    syncing = true;
    try {
      const memberRows = members.map(m => ({ id: m.id, name: m.name, group_name: m.group || 'Welpen', active: true }));
      if (memberRows.length) {
        const { error } = await client.from('scout_members').upsert(memberRows, { onConflict: 'id' });
        if (error) throw error;
      }
      const dates = new Set([...programs.map(p => p.date), ...Object.keys(attendances)]);
      const meetingRows = [...dates].map(date => {
        const p = programs.find(x => x.date === date);
        const old = [...knownMeetingIds].find(id => programs.some(x => x.id === id && x.date === date));
        return { id: p?.id || old || crypto.randomUUID(), meeting_date: date, title: p?.title || 'Opkomst', start_time: p?.time || '14:00', location: p?.location || '', kind: p?.kind || 'Spel', description: p?.description || '' };
      });
      const meetingIdByDate = {};
      if (meetingRows.length) {
        const { data, error } = await client.from('scout_meetings').upsert(meetingRows, { onConflict: 'meeting_date' }).select('id,meeting_date');
        if (error) throw error;
        for (const row of data || []) meetingIdByDate[row.meeting_date] = row.id;
      }
      const attendanceRows = [];
      for (const date of dates) for (const m of members) {
        const status = (attendances[date] || {})[m.id] || 'onbekend';
        attendanceRows.push({ meeting_id: meetingIdByDate[date], member_id: m.id, status, present: status === 'aanwezig', updated_at: new Date().toISOString() });
      }
      if (attendanceRows.length) {
        const { error } = await client.from('scout_attendance').upsert(attendanceRows, { onConflict: 'meeting_id,member_id' });
        if (error) throw error;
      }
      const currentMeetingIds = new Set((await client.from('scout_meetings').select('id')).data?.map(x => x.id) || []);
      const removedMeetings = [...knownMeetingIds].filter(id => !programs.some(p => p.id === id) && !meetingRows.some(p => p.id === id));
      for (const id of removedMeetings) await client.from('scout_attendance').delete().eq('meeting_id', id);
      if (removedMeetings.length) await client.from('scout_meetings').delete().in('id', removedMeetings);
      knownMeetingIds = new Set([...programs.map(p => p.id), ...meetingRows.map(p => p.id)]);
      knownMemberIds = new Set(members.map(m => m.id));
    } catch (error) {
      console.error('Kompas synchronisatie mislukt:', error);
      toast('Opslaan naar gedeelde database mislukt');
    } finally { syncing = false; }
  }
  async function enterApp(session) {
    try {
      const { data: access, error: accessError } = await client.from('scout_leaders').select('user_id').eq('user_id', session.user.id).maybeSingle();
      if (accessError) throw accessError;
      if (!access) { appShell.style.display = 'none'; gate.style.display = 'grid'; displayMessage('Je account is aangemeld, maar staat nog niet op de toegangs lijst. Voeg het account toe aan scout_leaders en laad deze pagina opnieuw.'); return; }
      const remote = await getRemote();
      applyRemote(remote);
      cloudReady = true;
      suppressSave = true;
      render();
      suppressSave = false;
      gate.style.display = 'none';
      appShell.style.display = 'grid';
      const out = document.createElement('button'); out.className = 'btn soft'; out.textContent = 'Afmelden'; out.onclick = async () => { await client.auth.signOut(); location.reload(); };
      document.querySelector('.topright').appendChild(out);
      displayMessage('');
      setInterval(async () => {
        if (!cloudReady || refreshBusy || syncing || saveTimer) return;
        refreshBusy = true;
        try { const latest = await getRemote(); applyRemote(latest); suppressSave = true; render(); suppressSave = false; }
        catch (e) { console.warn('Verversing gedeelde gegevens mislukt:', e); }
        finally { refreshBusy = false; }
      }, 20000);
    } catch (error) {
      cloudReady = false; appShell.style.display = 'none'; gate.style.display = 'grid';
      displayMessage('Kon de gedeelde gegevens niet laden: ' + errText(error));
    }
  }
  function hasRecoveryCallback() {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const queryParams = new URLSearchParams(window.location.search);
    // Supabase can return recovery links as either implicit tokens or a PKCE `code`.
    return hashParams.get('type') === 'recovery' || queryParams.get('type') === 'recovery' || queryParams.has('code');
  }
  let recoveryMode = hasRecoveryCallback();
  function showRecoveryForm() {
    recoveryMode = true;
    gate.style.display = 'grid';
    appShell.style.display = 'none';
    authForm.style.display = 'none';
    resetForm.style.display = 'block';
    displayMessage('Kies een nieuw wachtwoord voor Kompas.');
  }
  // Detect recovery tokens before getSession() can restore an older signed-in session.
  if (recoveryMode) showRecoveryForm();
  client.auth.onAuthStateChange((event) => {
    if (event === 'PASSWORD_RECOVERY') showRecoveryForm();
  });
  forgotButton.addEventListener('click', async () => {
    const email = authForm.elements.email.value.trim();
    if (!email) { displayMessage('Vul eerst je e-mailadres in.'); return; }
    displayMessage('Herstellink versturen...');
    const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + window.location.pathname });
    if (error) { displayMessage('Herstellink versturen mislukt. Probeer het later opnieuw.'); return; }
    displayMessage('Als dit e-mailadres een Kompas-account heeft, sturen we een herstellink. Controleer je inbox.');
  });
  resetForm.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(resetForm);
    const password = fd.get('password');
    if (password !== fd.get('confirmPassword')) { displayMessage('De wachtwoorden zijn niet hetzelfde.'); return; }
    displayMessage('Wachtwoord opslaan...');
    const { error } = await client.auth.updateUser({ password });
    if (error) { displayMessage('Wachtwoord wijzigen mislukt: ' + errText(error)); return; }
    recoveryMode = false;
    await client.auth.signOut();
    location.hash = '';
    resetForm.style.display = 'none';
    authForm.style.display = 'block';
    displayMessage('Wachtwoord aangepast. Meld je nu aan met je nieuwe wachtwoord.');
  });
  authForm.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(authForm);
    const email = fd.get('email'), password = fd.get('password');
    displayMessage('Bezig met aanmelden...');
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) { displayMessage('Aanmelden mislukt. Controleer e-mailadres en wachtwoord.'); return; }
    await enterApp(data.session);
  });
  const assistantForm = document.getElementById('assistantForm');
  const assistantInput = document.getElementById('assistantInput');
  const assistantLog = document.getElementById('assistantLog');
  const assistantSend = document.getElementById('assistantSend');
  const assistantHistory = [];
  function addChatMessage(text, role) {
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble ' + role;
    bubble.textContent = text;
    assistantLog.appendChild(bubble);
    assistantLog.scrollTop = assistantLog.scrollHeight;
    return bubble;
  }
  async function askAssistant(prompt) {
    const message = prompt.trim();
    if (!message || assistantSend.disabled) return;
    addChatMessage(message, 'user');
    assistantInput.value = '';
    assistantSend.disabled = true;
    assistantSend.textContent = 'Even denken…';
    const pending = addChatMessage('Ik denk mee…', 'assistant');
    try {
      const messages = [...assistantHistory, { role: 'user', content: message }].slice(-8);
      const { data, error } = await client.functions.invoke('kompas-assistant', { body: { messages } });
      if (error) {
        let detail = error.message || 'De assistent kon niet antwoorden.';
        try { const payload = await error.context?.json(); if (payload?.error) detail = payload.error; } catch {}
        throw new Error(detail);
      }
      pending.textContent = data?.answer || 'Ik kreeg geen antwoord terug. Probeer het opnieuw.';
      if (data?.answer) assistantHistory.push({ role: 'user', content: message }, { role: 'assistant', content: data.answer });
      if (assistantHistory.length > 8) assistantHistory.splice(0, assistantHistory.length - 8);
    } catch (error) {
      pending.textContent = error.message || 'De assistent is tijdelijk niet beschikbaar. Probeer het later opnieuw.';
    } finally {
      assistantSend.disabled = false;
      assistantSend.textContent = 'Verstuur';
      assistantInput.focus();
      assistantLog.scrollTop = assistantLog.scrollHeight;
    }
  }
  assistantForm.addEventListener('submit', event => { event.preventDefault(); askAssistant(assistantInput.value); });
  document.getElementById('clearAssistant').addEventListener('click', () => {
    assistantLog.replaceChildren();
    assistantHistory.length = 0;
    addChatMessage('Nieuw gesprek. Waar wil je mee aan de slag?', 'assistant');
    assistantInput.focus();
  });
  document.querySelectorAll('[data-prompt]').forEach(button => button.addEventListener('click', () => {
    assistantInput.value = button.dataset.prompt;
    assistantInput.focus();
  }));
  client.auth.getSession().then(({ data, error }) => {
    if (error) { displayMessage('Aanmelden is niet gelukt: ' + errText(error)); return; }
    if (data.session && (recoveryMode || hasRecoveryCallback())) return;
    if (data.session) enterApp(data.session);
  });
})();

