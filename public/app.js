// ============================================================================
// TASKIFY CEO CENTRAL DASHBOARD — CLEAN, ONE-PANEL EXECUTIVE SPA ENGINE
// ============================================================================

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const state = {
  token: localStorage.getItem('ceo_token') || null,
  user: null,
  theme: localStorage.getItem('ceo_theme') || 'light',
  activeTab: 'overview',
  selectedWorkspace: localStorage.getItem('ceo_workspace') || 'all',
  projectViewMode: localStorage.getItem('ceo_proj_view') || 'table',
  taskViewMode: localStorage.getItem('ceo_task_view') || 'table',
  dateFilter: { start_date: '', end_date: '' },
  meta: {
    workspaces: [],
    statuses: [],
    priorities: [],
    roles: [],
    permissions: [],
    tags: [],
    users: [],
    clients: [],
    cronState: null
  },
  overview: null,
  projects: [],
  tasks: [],
  meetings: [],
  cronDetails: null,
  charts: {
    projectsStatus: null,
    tasksStatus: null,
    teamWorkload: null
  }
};

const COLOR_BADGE_MAP = {
  primary: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800',
  secondary: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-700 dark:text-slate-300 dark:border-slate-600',
  success: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800',
  danger: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800',
  warning: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800',
  info: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800',
  dark: 'bg-slate-200 text-slate-800 border-slate-300 dark:bg-slate-700 dark:text-slate-200 dark:border-slate-600'
};

const CHART_HEX_MAP = {
  primary: '#2563eb',
  secondary: '#64748b',
  success: '#10b981',
  danger: '#ef4444',
  warning: '#f59e0b',
  info: '#0284c7',
  dark: '#334155'
};

function badgeClass(color) {
  return COLOR_BADGE_MAP[color] || COLOR_BADGE_MAP.secondary;
}

function chartColor(color, idx = 0) {
  const fallback = ['#2563eb', '#0284c7', '#10b981', '#f59e0b', '#ef4444', '#64748b'];
  return CHART_HEX_MAP[color] || fallback[idx % fallback.length];
}

function stripHtml(html) {
  if (!html) return '';
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const text = (tmp.textContent || tmp.innerText || '').trim();
  return text === 'null' ? '' : text;
}

function formatDate(dateStr) {
  if (!dateStr) return '—';
  return String(dateStr).substring(0, 10);
}

function formatTime12h(timeStr) {
  if (!timeStr) return '';
  const parts = String(timeStr).split(':');
  let h = parseInt(parts[0], 10);
  const m = parts[1] || '00';
  if (isNaN(h)) return timeStr;
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

function formatTimeSlotBadge(startTime, endTime) {
  if (!startTime || !endTime) return '<span class="text-slate-400">Anytime</span>';
  return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 font-mono text-[11px] font-semibold">🕒 ${formatTime12h(startTime)} – ${formatTime12h(endTime)}</span>`;
}

function isDateOverdue(dateStr, statusTitle = '', completion = 0) {
  if (!dateStr) return false;
  if (String(statusTitle).toLowerCase().includes('complete') || Number(completion) === 100) return false;
  const today = new Date().toISOString().substring(0, 10);
  return String(dateStr).substring(0, 10) < today;
}

function applyTheme() {
  if (state.theme === 'dark') {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }
}

function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  const bg = type === 'error'
    ? 'bg-red-600 text-white border-red-700'
    : 'bg-slate-900 text-white border-slate-800';
  el.className = `px-4 py-2.5 rounded-lg border shadow-lg text-xs font-medium flex items-center gap-2 transition-all duration-300 ${bg}`;
  el.innerHTML = `
    <span class="w-2 h-2 rounded-full ${type === 'error' ? 'bg-red-200' : 'bg-emerald-400'}"></span>
    <span>${message}</span>
  `;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

async function apiFetch(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) {
    headers['Authorization'] = `Bearer ${state.token}`;
  }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({ error: true, message: 'Invalid JSON response' }));
  if (res.status === 401 && !url.includes('/api/auth/login')) {
    handleLogout();
    throw new Error('Session expired');
  }
  if (!res.ok || data.error) {
    const err = new Error(data.message || 'API error');
    err.data = data;
    throw err;
  }
  return data;
}

// Saves a meeting; if it lands on someone's break, asks first and then saves again.
// Returns null when the user decides to go back and change the time.
async function saveMeetingWithBreakCheck(url, method, payload) {
  try {
    return await apiFetch(url, { method, body: JSON.stringify(payload) });
  } catch (err) {
    if (err.data?.code !== 'BREAK_CONFLICT' || !err.data.can_continue) throw err;
    const ok = confirm(`☕ This time overlaps a break:\n\n${err.data.lines.join('\n')}\n\nClick OK to book anyway, or Cancel to change the time.`);
    if (!ok) return null;
    return apiFetch(url, { method, body: JSON.stringify({ ...payload, confirm_break_conflict: true }) });
  }
}

// ============================================================================
// INITIALIZATION
// ============================================================================
document.addEventListener('DOMContentLoaded', async () => {
  applyTheme();
  lucide.createIcons();
  bindEvents();

  if (state.token) {
    try {
      const me = await apiFetch('/api/auth/me');
      state.user = me.user;
      await enterDashboard();
    } catch (e) {
      showLoginScreen();
    }
  } else {
    showLoginScreen();
  }
});

function showLoginScreen() {
  document.getElementById('login-view').classList.remove('hidden');
  document.getElementById('app-view').classList.add('hidden');
}

async function enterDashboard() {
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');

  const fullName = `${state.user.first_name || ''} ${state.user.last_name || ''}`.trim() || state.user.email;
  const initials = ((state.user.first_name?.[0] || '') + (state.user.last_name?.[0] || '')).toUpperCase() || 'CA';
  document.getElementById('user-name').textContent = fullName;
  document.getElementById('user-avatar').textContent = initials;
  document.getElementById('user-role-badge').textContent =
    state.user.roleNames?.length ? state.user.roleNames.join(', ') : 'Super Admin';

  setProjectViewMode(state.projectViewMode, false);
  setTaskViewMode(state.taskViewMode, false);
  applyRoleBasedVisibility();

  showTabPanel(readPageAddress().tab); // the right page straight away, its data follows
  await loadAllData();
  openPageFromAddress();
  await loadNotifications();

  // Poll notifications every 15 seconds so @mentions & task assignments appear live
  if (state.notifInterval) clearInterval(state.notifInterval);
  state.notifInterval = setInterval(() => {
    if (state.token) loadNotifications();
  }, 15000);
}

function userHasAnyPermission(permListStr) {
  if (!state.user) return false;
  if (state.user.isStrictAdmin) return true;
  if (!permListStr) return true;
  const userPerms = Array.isArray(state.user.permissions) ? state.user.permissions : [];
  const required = String(permListStr).split(',').map(s => s.trim()).filter(Boolean);
  return required.some(p => userPerms.includes(p));
}

function applyRoleBasedVisibility() {
  const isStrictAdmin = Boolean(state.user?.isStrictAdmin);

  // 1. Sidebar nav items with data-strict-admin or data-perm
  document.querySelectorAll('.perm-gated-nav').forEach(el => {
    const strictOnly = el.dataset.strictAdmin === 'true';
    const permAttr = el.dataset.perm || '';
    const allowed = strictOnly ? isStrictAdmin : userHasAnyPermission(permAttr);
    el.classList.toggle('hidden', !allowed);
  });

  // 2. Hide "People & Access" section label if all its items are hidden
  const peopleSection = document.getElementById('people-sidebar-section');
  if (peopleSection) {
    const anyPeopleVisible = ['team', 'clients', 'workspaces'].some(tab => {
      const btn = document.querySelector(`.nav-tab[data-tab="${tab}"]`);
      return btn && !btn.classList.contains('hidden');
    });
    peopleSection.classList.toggle('hidden', !anyPeopleVisible);
  }

  // 3. Hide "Automation & Admin" section label if all its items are hidden
  const adminSection = document.getElementById('admin-sidebar-section');
  if (adminSection) {
    const anyAdminVisible = Array.from(document.querySelectorAll('.admin-section-item')).some(
      el => !el.classList.contains('hidden')
    );
    adminSection.classList.toggle('hidden', !anyAdminVisible);
  }

  // 4. Header quick action buttons (Create Project / Task / Meeting)
  document.querySelectorAll('.perm-gated-btn').forEach(el => {
    const permAttr = el.dataset.perm || '';
    const allowed = userHasAnyPermission(permAttr);
    el.classList.toggle('hidden', !allowed);
  });

  // 5. Rename Settings label to "Statuses & Tags" for non-admins (Roles card is hidden)
  const settingsLabel = document.getElementById('nav-settings-label');
  if (settingsLabel) {
    settingsLabel.textContent = isStrictAdmin ? 'Statuses, Roles & Tags' : 'Statuses & Tags';
  }
}

window.toggleMobileSidebar = function(open) {
  const sidebar = document.getElementById('app-sidebar');
  const backdrop = document.getElementById('mobile-sidebar-backdrop');
  if (!sidebar || !backdrop) return;
  const shouldOpen = open !== undefined ? open : sidebar.classList.contains('-translate-x-full');
  if (shouldOpen) {
    sidebar.classList.remove('-translate-x-full');
    backdrop.classList.remove('hidden');
  } else {
    sidebar.classList.add('-translate-x-full');
    backdrop.classList.add('hidden');
  }
};

async function handleLogout() {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) {}
  state.token = null;
  state.user = null;
  clearBreakCaches();
  localStorage.removeItem('ceo_token');
  history.replaceState(null, '', location.pathname); // the next person starts on the first page
  showLoginScreen();
}

// ============================================================================
// DATA SYNC
// ============================================================================
async function loadAllData() {
  try {
    const qs = new URLSearchParams({ workspace_id: state.selectedWorkspace });
    if (state.dateFilter.start_date) qs.set('start_date', state.dateFilter.start_date);
    if (state.dateFilter.end_date) qs.set('end_date', state.dateFilter.end_date);

    const [metaRes, overviewRes, projectsRes, tasksRes, meetingsRes, cronRes] = await Promise.all([
      apiFetch('/api/meta'),
      apiFetch(`/api/overview?${qs.toString()}`),
      apiFetch(`/api/projects?workspace_id=${state.selectedWorkspace}`),
      apiFetch(`/api/tasks?workspace_id=${state.selectedWorkspace}`),
      apiFetch(`/api/meetings?workspace_id=${state.selectedWorkspace}`),
      apiFetch('/api/cron/status')
    ]);

    state.meta = metaRes;
    state.overview = overviewRes;
    state.projects = projectsRes.projects || [];
    state.tasks = tasksRes.tasks || [];
    state.meetings = meetingsRes.meetings || [];
    state.meetingRecurringRules = meetingsRes.recurringRules || [];
    state.cronDetails = cronRes;

    if (overviewRes.queryTimeMs !== undefined) {
      document.getElementById('query-speed-badge').textContent = `${overviewRes.queryTimeMs} ms`;
    }

    populateWorkspaceSelector();
    populateFilterDropdowns();
    updateNavBadges();

    renderOverview();
    loadOverviewChecklist();
    loadExecCalendarActivity();
    renderProjectsViews();
    renderTasksViews();
    renderMeetingsTable();
    renderTeamTable();
    renderClientsTable();
    renderWorkspacesGrid();
    renderCronTab();
    renderSettingsTab();
    renderActivityAndLeavesTab();
    lucide.createIcons();
  } catch (err) {
    showToast(err.message || 'Failed to sync data', 'error');
  }
}

function populateWorkspaceSelector() {
  const select = document.getElementById('global-workspace-select');
  let current = state.selectedWorkspace;
  // If previously selected workspace was moved to deletion hold, reset cleanly to 'all'
  if (current !== 'all' && !state.meta.workspaces.some(w => String(w.id) === String(current))) {
    current = 'all';
    state.selectedWorkspace = 'all';
    localStorage.setItem('ceo_workspace', 'all');
  }
  select.innerHTML = `<option value="all">All Workspaces (Company-Wide)</option>`;
  state.meta.workspaces.forEach(w => {
    const opt = document.createElement('option');
    opt.value = String(w.id);
    opt.textContent = `${w.title} (${w.projects_count} proj / ${w.tasks_count} tasks)`;
    select.appendChild(opt);
  });
  select.value = current;

  const activeWs = state.meta.workspaces.find(w => String(w.id) === String(current));
  document.getElementById('active-workspace-pill').textContent =
    activeWs ? `Workspace: ${activeWs.title}` : 'All Workspaces';
}

function populateFilterDropdowns() {
  const curPS = document.getElementById('filter-project-status')?.value || '';
  const curTS = document.getElementById('filter-task-status')?.value || '';
  const statusOptions = `<option value="">All Statuses</option>` +
    state.meta.statuses.map(s => `<option value="${s.id}">${s.title}</option>`).join('');
  document.getElementById('filter-project-status').innerHTML = statusOptions;
  document.getElementById('filter-task-status').innerHTML = statusOptions;
  document.getElementById('filter-project-status').value = curPS;
  document.getElementById('filter-task-status').value = curTS;

  const curPP = document.getElementById('filter-project-priority')?.value || '';
  const curTP = document.getElementById('filter-task-priority')?.value || '';
  const priorityOptions = `<option value="">All Priorities</option>` +
    state.meta.priorities.map(p => `<option value="${p.id}">${p.title}</option>`).join('');
  document.getElementById('filter-project-priority').innerHTML = priorityOptions;
  document.getElementById('filter-task-priority').innerHTML = priorityOptions;
  document.getElementById('filter-project-priority').value = curPP;
  document.getElementById('filter-task-priority').value = curTP;

  const curPU = document.getElementById('filter-project-user')?.value || '';
  const curTU = document.getElementById('filter-task-user')?.value || '';
  const userOptions = `<option value="">All Team Members</option>` +
    state.meta.users.map(u => `<option value="${u.id}">${u.first_name} ${u.last_name}</option>`).join('');
  document.getElementById('filter-project-user').innerHTML = userOptions;
  document.getElementById('filter-task-user').innerHTML = userOptions;
  document.getElementById('filter-project-user').value = curPU;
  document.getElementById('filter-task-user').value = curTU;

  const curTProj = document.getElementById('filter-task-project')?.value || '';
  const projOptions = `<option value="">All Projects</option>` +
    state.projects.map(p => `<option value="${p.id}">${p.title}</option>`).join('');
  document.getElementById('filter-task-project').innerHTML = projOptions;
  document.getElementById('filter-task-project').value = curTProj;
}

function updateNavBadges() {
  document.getElementById('nav-projects-badge').textContent = state.projects.length;
  document.getElementById('nav-tasks-badge').textContent = state.tasks.length;
  document.getElementById('nav-meetings-badge').textContent = state.meetings.length;
  document.getElementById('nav-users-badge').textContent = state.meta.users.length;
  document.getElementById('nav-clients-badge').textContent = state.meta.clients.length;
  document.getElementById('nav-workspaces-badge').textContent = state.meta.workspaces.length;
}

// ============================================================================
// TAB 1: EXECUTIVE SUMMARY (TODAY'S COVERAGE + MEETINGS + AGENDAS + WORKLOAD)
// ============================================================================
function renderOverview() {
  const ov = state.overview;
  if (!ov) return;

  const ps = ov.projectStats || {};
  const ts = ov.taskStats || {};
  const tds = ov.todayTaskStats || {};

  // Today's Task Coverage Card
  const todayTotal = Number(tds.today_total || 0);
  const todayCovered = Number(tds.today_covered || 0);
  const todayRemaining = Number(tds.today_remaining || 0);
  const todayPct = todayTotal > 0 ? Math.round((todayCovered / todayTotal) * 100) : 0;

  document.getElementById('kpi-today-total').textContent = todayTotal;
  document.getElementById('kpi-today-covered').textContent = todayCovered;
  document.getElementById('kpi-today-remaining').textContent = todayRemaining;
  document.getElementById('kpi-today-pct').textContent = `${todayPct}%`;
  document.getElementById('kpi-today-bar').style.width = `${todayPct}%`;

  // Portfolio & Tasks KPIs
  const totalProjects = Number(ps.total_projects || 0);
  const activeProjects = Number(ps.active_projects || 0);
  const completedProjects = Number(ps.completed_projects || 0);
  const overdueProjects = Number(ps.overdue_projects || 0);

  const totalTasks = Number(ts.total_tasks || 0);
  const completedTasks = Number(ts.completed_tasks || 0);
  const inProgressTasks = Number(ts.in_progress_tasks || 0);
  const overdueTasks = Number(ts.overdue_tasks || 0);
  const dueTodayTasks = Number(ts.due_today_tasks || 0);
  const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  document.getElementById('kpi-total-projects').textContent = totalProjects;
  document.getElementById('kpi-active-projects').textContent = `${activeProjects} active`;
  document.getElementById('kpi-completed-projects').textContent = completedProjects;
  document.getElementById('kpi-overdue-projects').textContent = overdueProjects;

  document.getElementById('kpi-total-tasks').textContent = totalTasks;
  document.getElementById('kpi-completion-rate').textContent = `${completionRate}% done`;
  document.getElementById('kpi-completed-tasks').textContent = completedTasks;
  document.getElementById('kpi-inprogress-tasks').textContent = inProgressTasks;

  document.getElementById('kpi-overdue-tasks').textContent = overdueTasks;
  document.getElementById('kpi-duetoday-tasks').textContent = dueTodayTasks;
  document.getElementById('kpi-avg-progress').textContent = `${ts.avg_completion || completionRate}%`;

  const todayMeetingsCount = (ov.todayMeetingsList || []).filter(m => Number(m.is_today) === 1).length;
  document.getElementById('kpi-today-meetings').textContent = todayMeetingsCount;
  document.getElementById('kpi-total-users').textContent = (ov.teamWorkload || []).length;
  document.getElementById('kpi-total-workspaces').textContent = state.meta.workspaces.length;

  // Today's Action Plan & Time-Slot Tasks Table
  const todayTbody = document.getElementById('overview-today-tasks-tbody');
  const todayTasks = ov.todayTasksList || [];
  if (todayTasks.length === 0) {
    todayTbody.innerHTML = `
      <tr>
        <td colspan="5" class="py-8 text-center text-slate-400">
          No tasks specifically scheduled for today yet. Click <strong>"+ Schedule Time-Slot Task"</strong> above to assign a time-based task (e.g. 9:00 AM – 11:00 AM).
        </td>
      </tr>
    `;
  } else {
    todayTbody.innerHTML = todayTasks.map(t => {
      const isCovered = String(t.status_title).toLowerCase().includes('complete') || Number(t.completion_percentage) === 100;
      const statusOpts = state.meta.statuses.map(s =>
        `<option value="${s.id}" ${Number(s.id) === Number(t.status_id) ? 'selected' : ''}>${s.title}</option>`
      ).join('');

      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition ${isCovered ? 'bg-emerald-50/30 dark:bg-emerald-950/10' : ''}">
          <td class="py-3 px-4 whitespace-nowrap">
            ${formatTimeSlotBadge(t.start_time, t.end_time)}
            ${t.recurring_frequency ? `<div class="text-[10px] text-emerald-600 font-semibold mt-0.5">🔁 Repeats ${t.recurring_frequency}</div>` : ''}
          </td>
          <td class="py-3 px-3">
            <button onclick="openDiscussionModal('task', ${t.id})" class="font-bold text-slate-900 dark:text-white hover:text-blue-600 text-left block ${isCovered ? 'line-through text-slate-400' : ''}">
              ${t.title}
            </button>
            <span class="text-[11px] text-slate-500">${t.project_title || ''}</span>
          </td>
          <td class="py-3 px-3 text-slate-600 dark:text-slate-300 font-medium">${t.assignees || 'Unassigned'}</td>
          <td class="py-3 px-3">
            <span class="px-2 py-0.5 rounded text-[10px] font-medium border ${badgeClass(t.priority_color)}">
              ${t.priority_title || 'Normal'}
            </span>
          </td>
          <td class="py-3 px-3">
            <div class="flex items-center gap-2">
              <select onchange="quickUpdateTaskStatus(${t.id}, this.value)"
                class="px-2 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-[11px] font-medium">
                ${statusOpts}
              </select>
              <button onclick="openDiscussionModal('task', ${t.id})" class="px-2 py-1 rounded bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200 text-[11px] font-semibold">
                View Task
              </button>
              ${isCovered
                ? `<span class="text-emerald-600 font-bold text-[11px]">✓ Covered</span>`
                : `<span class="text-amber-600 font-semibold text-[11px]">Pending</span>`}
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  // Today's & Upcoming Meetings & Agendas Panel
  const meetingsListEl = document.getElementById('overview-meetings-list');
  const meetingsList = ov.todayMeetingsList || [];
  if (meetingsList.length === 0) {
    meetingsListEl.innerHTML = `
      <div class="text-center py-8 text-xs text-slate-400">
        <p class="mb-2">No meetings or agendas scheduled for today.</p>
        <button onclick="openMeetingModal()" class="px-3 py-1.5 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
          + Schedule First Meeting / Agenda
        </button>
      </div>
    `;
  } else {
    meetingsListEl.innerHTML = meetingsList.map(m => {
      const datePart = String(m.start_date_time).substring(0, 10);
      const startPart = formatTime12h(String(m.start_date_time).substring(11, 16));
      const endPart = formatTime12h(String(m.end_date_time).substring(11, 16));
      const isToday = Number(m.is_today) === 1;

      return `
        <div class="p-3.5 rounded-xl border ${isToday ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-300 dark:border-emerald-800' : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-700'}">
          <div class="flex items-start justify-between gap-2">
            <div>
              <div class="flex items-center gap-1.5">
                ${isToday ? `<span class="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-bold">TODAY</span>` : `<span class="text-[11px] font-mono text-slate-500">${datePart}</span>`}
                <span class="font-mono text-xs font-bold text-slate-700 dark:text-slate-200">${startPart} – ${endPart}</span>
              </div>
              <h4 class="font-bold text-slate-900 dark:text-white text-sm mt-1">${m.title}</h4>
              <p class="text-[11px] text-slate-500 mt-1">Participants: <strong class="text-slate-700 dark:text-slate-300">${m.participants || 'Team'}</strong></p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button onclick="openMeetingMomModal(${m.id})" class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold shadow-xs">
                📝 Attendance & MoM
              </button>
              <button onclick="deleteMeeting(${m.id})" class="text-slate-400 hover:text-red-600 p-1" title="Remove">
                <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
              </button>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  renderCharts(ov);

  // Active Projects Table
  const projTbody = document.getElementById('overview-projects-tbody');
  if (!ov.atRiskProjects || ov.atRiskProjects.length === 0) {
    projTbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-slate-400">No projects found.</td></tr>`;
  } else {
    projTbody.innerHTML = ov.atRiskProjects.slice(0, 8).map(p => {
      const totalT = Number(p.total_tasks || 0);
      const compT = Number(p.completed_tasks || 0);
      const pct = totalT > 0 ? Math.round((compT / totalT) * 100) : 0;
      const overdueT = Number(p.overdue_tasks || 0);
      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
          <td class="py-3 px-4">
            <button onclick="openProjectDetailModal(${p.id})" class="font-semibold text-slate-900 dark:text-white hover:text-blue-600 text-left">
              ${p.title}
            </button>
            <div class="text-[11px] text-slate-500 flex items-center gap-2">
              <span>${p.workspace_title || ''}</span>
              ${overdueT > 0 ? `<span class="text-red-600 font-semibold">• ${overdueT} overdue</span>` : ''}
            </div>
          </td>
          <td class="py-3 px-3">
            <span class="px-2 py-0.5 rounded-md text-[11px] font-medium border ${badgeClass(p.status_color)}">
              ${p.status_title || 'Unassigned'}
            </span>
          </td>
          <td class="py-3 px-3">
            <span class="px-2 py-0.5 rounded-md text-[11px] font-medium border ${badgeClass(p.priority_color)}">
              ${p.priority_title || 'Normal'}
            </span>
          </td>
          <td class="py-3 px-3 min-w-[120px]">
            <div class="flex items-center justify-between text-[11px] mb-1">
              <span class="text-slate-600 dark:text-slate-300">${compT}/${totalT} tasks</span>
              <span class="font-semibold text-slate-800 dark:text-slate-200">${pct}%</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div class="h-full bg-blue-600" style="width:${pct}%"></div>
            </div>
          </td>
          <td class="py-3 px-4 text-right">
            <button onclick="openProjectModal(${p.id})" class="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">
              Edit
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }

  // Team Workload Summary Table
  const teamTbody = document.getElementById('overview-team-tbody');
  if (!ov.teamWorkload || ov.teamWorkload.length === 0) {
    teamTbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-400">No team members found.</td></tr>`;
  } else {
    teamTbody.innerHTML = ov.teamWorkload.map(u => {
      const initials = ((u.first_name?.[0] || '') + (u.last_name?.[0] || '')).toUpperCase();
      return `
        <tr onclick="filterTasksByMember(${u.id})" class="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-700/40 transition" title="Click to view ${u.first_name}'s tasks">
          <td class="py-3 px-4">
            <div class="flex items-center gap-2.5">
              <div class="w-7 h-7 rounded-full bg-blue-50 dark:bg-blue-900/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 flex items-center justify-center font-bold text-[11px]">
                ${initials}
              </div>
              <div>
                <div class="font-semibold text-slate-900 dark:text-white">${u.first_name} ${u.last_name}</div>
                <div class="text-[10px] text-slate-500">${u.email}</div>
              </div>
            </div>
          </td>
          <td class="py-3 px-3">
            <span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">
              ${u.role_name || 'Member'}
            </span>
          </td>
          <td class="py-3 px-3 text-center font-semibold text-slate-700 dark:text-slate-200">${u.assigned_projects || 0}</td>
          <td class="py-3 px-3 text-center">
            <span class="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-semibold">${u.open_tasks || 0}</span>
          </td>
          <td class="py-3 px-3 text-center">
            <span class="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 font-semibold">${u.completed_tasks || 0}</span>
          </td>
          <td class="py-3 px-4 text-center">
            ${Number(u.overdue_tasks) > 0
              ? `<span class="px-2 py-0.5 rounded-full bg-red-50 text-red-700 font-bold border border-red-200">${u.overdue_tasks}</span>`
              : `<span class="text-slate-400">0</span>`}
          </td>
        </tr>
      `;
    }).join('');
  }

  // All Open Tasks Table
  const urgentTbody = document.getElementById('overview-urgent-tasks-tbody');
  if (!ov.urgentTasks || ov.urgentTasks.length === 0) {
    urgentTbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-400">All tasks are completed!</td></tr>`;
  } else {
    urgentTbody.innerHTML = ov.urgentTasks.slice(0, 10).map(t => {
      const overdue = isDateOverdue(t.due_date, t.status_title, t.completion_percentage);
      const statusOpts = state.meta.statuses.map(s =>
        `<option value="${s.id}" ${Number(s.id) === Number(t.status_id) ? 'selected' : ''}>${s.title}</option>`
      ).join('');

      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
          <td class="py-2.5 px-4">
            <button onclick="openDiscussionModal('task', ${t.id})" class="font-semibold text-slate-900 dark:text-white hover:text-blue-600 text-left">
              ${t.title}
            </button>
            ${t.recurring_frequency ? `<span class="ml-1 text-[10px] text-emerald-600 font-semibold">🔁 ${t.recurring_frequency}</span>` : ''}
          </td>
          <td class="py-2.5 px-3 text-slate-600 dark:text-slate-300">${t.project_title || '—'}</td>
          <td class="py-2.5 px-3">${formatTimeSlotBadge(t.start_time, t.end_time)}</td>
          <td class="py-2.5 px-3 text-slate-500">${t.assignees || 'Unassigned'}</td>
          <td class="py-2.5 px-3">
            <select onchange="quickUpdateTaskStatus(${t.id}, this.value)"
              class="px-2 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-[11px] font-medium">
              ${statusOpts}
            </select>
          </td>
          <td class="py-2.5 px-4 text-right font-mono text-[11px] ${overdue ? 'text-red-600 font-bold' : 'text-slate-500'}">
            ${formatDate(t.due_date)}
          </td>
        </tr>
      `;
    }).join('');
  }

  // CEO Quick Checklist
  const todosContainer = document.getElementById('overview-todos-list');
  const todos = ov.todos || [];
  if (todos.length === 0) {
    todosContainer.innerHTML = `<p class="text-xs text-slate-400 py-4 text-center">No personal checklist items yet.</p>`;
  } else {
    todosContainer.innerHTML = todos.map(td => `
      <div class="flex items-center justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-700">
        <label class="flex items-center gap-2 cursor-pointer flex-1 min-w-0">
          <input type="checkbox" ${td.is_completed ? 'checked' : ''} onchange="toggleTodo(${td.id})" class="rounded text-blue-600" />
          <span class="text-xs truncate ${td.is_completed ? 'line-through text-slate-400' : 'text-slate-800 dark:text-slate-200 font-medium'}">${td.title}</span>
        </label>
        <button onclick="deleteTodo(${td.id})" class="text-slate-400 hover:text-red-600 ml-2">
          <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
        </button>
      </div>
    `).join('');
  }
}

window.filterTasksByMember = function(userId) {
  document.getElementById('filter-task-user').value = String(userId);
  switchTab('tasks');
  renderTasksViews();
};

// ============================================================================
// CENTRAL EXECUTIVE DAILY ACTIVITY CALENDAR (Done, Started, Planned, Meetings, Activity)
// ============================================================================
const execCalState = {
  month: new Date().toISOString().substring(0, 7), // YYYY-MM
  selectedDate: new Date().toISOString().substring(0, 10), // YYYY-MM-DD
  dayFilter: 'all',
  days: {}
};

window.shiftExecCalendarMonth = function(deltaMonths) {
  if (deltaMonths === 0) {
    const now = new Date();
    execCalState.month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    execCalState.selectedDate = `${execCalState.month}-${String(now.getDate()).padStart(2, '0')}`;
  } else {
    const [y, m] = execCalState.month.split('-').map(Number);
    const d = new Date(y, m - 1 + deltaMonths, 1);
    execCalState.month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    execCalState.selectedDate = `${execCalState.month}-01`;
  }
  loadExecCalendarActivity();
};

window.selectExecCalDate = function(dateStr) {
  execCalState.selectedDate = dateStr;
  renderExecCalendarGrid();
  renderExecCalendarDayBriefing();
};

window.setExecCalDayFilter = function(filterKey) {
  execCalState.dayFilter = filterKey;
  document.querySelectorAll('.exec-cal-day-tab').forEach(btn => {
    const act = btn.dataset.dayTab === filterKey;
    btn.className = `exec-cal-day-tab px-2.5 py-1 rounded-md transition ${
      act
        ? 'bg-slate-900 dark:bg-blue-600 text-white font-bold'
        : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-semibold hover:border-blue-400'
    }`;
  });
  renderExecCalendarDayBriefing();
};

async function loadExecCalendarActivity() {
  const grid = document.getElementById('exec-cal-grid');
  if (!grid) return;
  try {
    const res = await apiFetch(`/api/calendar-activity?month=${execCalState.month}&workspace_id=${state.selectedWorkspace}`);
    execCalState.days = res.days || {};
    renderExecCalendarGrid();
    renderExecCalendarDayBriefing();
  } catch (err) {
    console.warn('Calendar load warning:', err.message);
  }
}

function getClientOffDayInfo(dateStr) {
  const cal = state.meta?.holidayCalendar;
  if (!dateStr || !cal) return { isOff: false };
  const d = String(dateStr).substring(0, 10);
  const hol = (cal.holidays || []).find(h => h.date === d);
  if (hol) return { isOff: true, type: 'holiday', label: hol.name };
  const dow = new Date(d + 'T12:00:00Z').getUTCDay();
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  if ((cal.weekly_off_days || []).includes(dow)) {
    return { isOff: true, type: 'weekend', label: `${names[dow]} (Weekly Off)` };
  }
  return { isOff: false };
}

function renderExecCalendarGrid() {
  const grid = document.getElementById('exec-cal-grid');
  const labelEl = document.getElementById('exec-cal-month-label');
  if (!grid) return;

  const [y, m] = execCalState.month.split('-').map(Number);
  const firstOfMonth = new Date(y, m - 1, 1);
  const daysInMonth = new Date(y, m, 0).getDate();
  const startOffset = (firstOfMonth.getDay() + 6) % 7; // Monday = 0

  if (labelEl) {
    labelEl.textContent = firstOfMonth.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  }

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  let html = '';
  for (let i = 0; i < startOffset; i++) {
    html += `<div class="min-h-[64px] sm:min-h-[76px] rounded-lg bg-slate-50/50 dark:bg-slate-900/20"></div>`;
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dStr = `${execCalState.month}-${String(day).padStart(2, '0')}`;
    const info = execCalState.days[dStr] || { done: [], started: [], planned: [], meetings: [], activities: [] };
    const offInfo = getClientOffDayInfo(dStr);
    const isToday = dStr === todayStr;
    const isSelected = dStr === execCalState.selectedDate;

    const doneC = info.done.length;
    const startC = info.started.length;
    const planC = info.planned.length;
    const meetC = info.meetings.length;
    const actC = info.activities.length;
    const hasAny = doneC + startC + planC + meetC + actC > 0;

    let badges = '';
    if (offInfo.isOff && offInfo.type === 'holiday') {
      badges += `<span class="px-1 py-0.2 rounded bg-purple-600 text-white text-[9px] font-bold truncate max-w-full" title="${escapeHtml(offInfo.label)}">🏖 ${escapeHtml(offInfo.label)}</span>`;
    } else if (offInfo.isOff) {
      badges += `<span class="px-1 py-0.2 rounded bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 text-[9px] font-bold" title="${escapeHtml(offInfo.label)}">OFF</span>`;
    }
    if (doneC) badges += `<span class="px-1 py-0.2 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 text-[9px] font-bold" title="${doneC} Done">✓${doneC}</span>`;
    if (startC) badges += `<span class="px-1 py-0.2 rounded bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 text-[9px] font-bold" title="${startC} Started">▶${startC}</span>`;
    if (planC) badges += `<span class="px-1 py-0.2 rounded bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 text-[9px] font-bold" title="${planC} Planned">📋${planC}</span>`;
    if (meetC) badges += `<span class="px-1 py-0.2 rounded bg-teal-100 dark:bg-teal-950 text-teal-700 dark:text-teal-300 text-[9px] font-bold" title="${meetC} Meetings">📅${meetC}</span>`;
    if (actC && !doneC && !startC && !planC && !meetC) {
      badges += `<span class="px-1 py-0.2 rounded bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 text-[9px] font-bold" title="${actC} Activity">⚡${actC}</span>`;
    }

    const cellCls = isSelected
      ? 'border-blue-600 ring-2 ring-blue-200 dark:ring-blue-900 bg-blue-50/50 dark:bg-blue-950/30'
      : (offInfo.isOff && offInfo.type === 'holiday'
        ? 'border-purple-300 dark:border-purple-800 bg-purple-50/60 dark:bg-purple-950/30 hover:border-purple-500'
        : (isToday
          ? 'border-emerald-400 bg-emerald-50/40 dark:bg-emerald-950/20'
          : (offInfo.isOff
            ? 'border-slate-200/80 dark:border-slate-800 bg-purple-50/25 dark:bg-slate-900/60 hover:border-purple-300'
            : (hasAny
              ? 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-blue-400'
              : 'border-slate-100 dark:border-slate-800 bg-slate-50/30 dark:bg-slate-900/30 hover:border-slate-300'))));

    html += `
      <button type="button" onclick="selectExecCalDate('${dStr}')"
        class="min-h-[64px] sm:min-h-[76px] p-1.5 rounded-lg border text-left flex flex-col justify-between transition ${cellCls}">
        <div class="flex items-center justify-between w-full">
          <span class="text-xs font-bold ${isToday ? 'px-1.5 py-0.2 rounded-full bg-emerald-600 text-white' : (isSelected ? 'text-blue-700 dark:text-blue-300' : 'text-slate-700 dark:text-slate-200')}">${day}</span>
          ${actC > 0 && (doneC || startC || planC || meetC) ? `<span class="w-1.5 h-1.5 rounded-full bg-purple-500" title="${actC} activity log event(s)"></span>` : ''}
        </div>
        <div class="flex flex-wrap gap-0.5 mt-1">${badges}</div>
      </button>
    `;
  }

  grid.innerHTML = html;
}

function renderExecCalendarDayBriefing() {
  const dateLabelEl = document.getElementById('exec-cal-selected-date-label');
  const pillsEl = document.getElementById('exec-cal-day-pills');
  const detailsEl = document.getElementById('exec-cal-day-details');
  if (!detailsEl) return;

  const dStr = execCalState.selectedDate;
  const dObj = new Date(dStr + 'T00:00:00');
  if (dateLabelEl) {
    dateLabelEl.textContent = dObj.toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'short', year: 'numeric' });
  }

  const info = execCalState.days[dStr] || { done: [], started: [], planned: [], meetings: [], activities: [] };
  if (pillsEl) {
    pillsEl.innerHTML = `
      <span class="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">✓ ${info.done.length} Done</span>
      <span class="px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">▶ ${info.started.length} Started</span>
      <span class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">📋 ${info.planned.length} Planned</span>
    `;
  }

  const f = execCalState.dayFilter || 'all';
  const sections = [];

  const renderTaskCard = (t, badgeHtml, borderCls) => `
    <div onclick="openDiscussionModal('task', ${t.id})"
      class="cursor-pointer p-2.5 rounded-lg bg-white dark:bg-slate-800 border ${borderCls} hover:shadow-xs transition">
      <div class="flex items-center justify-between gap-2">
        <span class="font-bold text-slate-900 dark:text-white truncate">${t.title}</span>
        ${badgeHtml}
      </div>
      <div class="text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-2">
        <span>${t.project_title || 'General'}</span>
        <span>•</span>
        <span>${t.assignees}</span>
        ${t.start_time && t.end_time ? `<span>• 🕒 ${formatTime12h(t.start_time)}–${formatTime12h(t.end_time)}</span>` : ''}
      </div>
    </div>
  `;

  if ((f === 'all' || f === 'done') && info.done.length > 0) {
    sections.push(`
      <div class="space-y-1.5">
        <div class="text-[10px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">✓ Tasks Completed (${info.done.length})</div>
        ${info.done.map(t => renderTaskCard(t, `<span class="shrink-0 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">Done</span>`, 'border-emerald-200 dark:border-emerald-900')).join('')}
      </div>
    `);
  }

  if ((f === 'all' || f === 'started') && info.started.length > 0) {
    sections.push(`
      <div class="space-y-1.5">
        <div class="text-[10px] font-bold uppercase tracking-wider text-blue-700 dark:text-blue-400">▶ Started / In Progress (${info.started.length})</div>
        ${info.started.map(t => renderTaskCard(t, `<span class="shrink-0 px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 text-[10px] font-bold">${t.status_title}</span>`, 'border-blue-200 dark:border-blue-900')).join('')}
      </div>
    `);
  }

  if ((f === 'all' || f === 'planned') && info.planned.length > 0) {
    sections.push(`
      <div class="space-y-1.5">
        <div class="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">📋 Planned / Scheduled (${info.planned.length})</div>
        ${info.planned.map(t => renderTaskCard(t, `<span class="shrink-0 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-bold">${t.status_title}</span>`, 'border-amber-200 dark:border-amber-900')).join('')}
      </div>
    `);
  }

  if ((f === 'all' || f === 'meetings') && info.meetings.length > 0) {
    sections.push(`
      <div class="space-y-1.5">
        <div class="text-[10px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-400">📅 Meetings Held / Scheduled (${info.meetings.length})</div>
        ${info.meetings.map(m => `
          <div onclick="openMeetingMomModal(${m.id})"
            class="cursor-pointer p-2.5 rounded-lg bg-white dark:bg-slate-800 border border-teal-200 dark:border-teal-900 hover:shadow-xs transition">
            <div class="flex items-center justify-between gap-2">
              <span class="font-bold text-slate-900 dark:text-white truncate">${m.title}</span>
              <span class="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded bg-teal-50 text-teal-700 border border-teal-200 font-bold">${formatTime12h(m.start_time)}–${formatTime12h(m.end_time)}</span>
            </div>
            <div class="text-[11px] text-slate-500 mt-0.5">Participants: ${m.participants}</div>
          </div>
        `).join('')}
      </div>
    `);
  }

  if ((f === 'all' || f === 'activities') && info.activities.length > 0) {
    sections.push(`
      <div class="space-y-1.5">
        <div class="text-[10px] font-bold uppercase tracking-wider text-purple-700 dark:text-purple-400">⚡ Activity Log (${info.activities.length})</div>
        ${info.activities.map(a => `
          <div class="p-2 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-start justify-between gap-2">
            <span class="text-slate-700 dark:text-slate-200 leading-snug">${a.message}</span>
            <span class="shrink-0 font-mono text-[10px] text-slate-400">${a.time}</span>
          </div>
        `).join('')}
      </div>
    `);
  }

  if (sections.length === 0) {
    detailsEl.innerHTML = `
      <div class="text-center py-10 text-slate-400 space-y-2">
        <p>No tasks, meetings, or activity recorded for <strong>${dStr}</strong>.</p>
        <button type="button" onclick="openTaskModal()" class="px-3 py-1.5 rounded-lg bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 border border-blue-200 font-semibold text-xs">
          + Plan a Task
        </button>
      </div>
    `;
  } else {
    detailsEl.innerHTML = sections.join('');
  }
}

function renderCharts(ov) {
  const textColor = state.theme === 'dark' ? '#cbd5e1' : '#475569';

  const pLabels = (ov.projectsByStatus || []).map(x => x.title);
  const pCounts = (ov.projectsByStatus || []).map(x => Number(x.count || 0));
  const pColors = (ov.projectsByStatus || []).map((x, i) => chartColor(x.color, i));

  if (state.charts.projectsStatus) state.charts.projectsStatus.destroy();
  state.charts.projectsStatus = new Chart(document.getElementById('chart-projects-status'), {
    type: 'doughnut',
    data: {
      labels: pLabels,
      datasets: [{ data: pCounts, backgroundColor: pColors, borderWidth: 1 }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '65%',
      plugins: {
        legend: { position: 'right', labels: { color: textColor, font: { size: 11 }, boxWidth: 12 } }
      }
    }
  });

  const tLabels = (ov.tasksByStatus || []).map(x => x.title);
  const tCounts = (ov.tasksByStatus || []).map(x => Number(x.count || 0));
  const tColors = (ov.tasksByStatus || []).map((x, i) => chartColor(x.color, i));

  if (state.charts.tasksStatus) state.charts.tasksStatus.destroy();
  state.charts.tasksStatus = new Chart(document.getElementById('chart-tasks-status'), {
    type: 'doughnut',
    data: {
      labels: tLabels,
      datasets: [{ data: tCounts, backgroundColor: tColors, borderWidth: 1 }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '65%',
      plugins: {
        legend: { position: 'right', labels: { color: textColor, font: { size: 11 }, boxWidth: 12 } }
      }
    }
  });

  const members = (ov.teamWorkload || []).slice(0, 6);
  const mLabels = members.map(m => m.first_name);
  const mOpen = members.map(m => Number(m.open_tasks || 0));
  const mCompleted = members.map(m => Number(m.completed_tasks || 0));

  if (state.charts.teamWorkload) state.charts.teamWorkload.destroy();
  state.charts.teamWorkload = new Chart(document.getElementById('chart-team-workload'), {
    type: 'bar',
    data: {
      labels: mLabels,
      datasets: [
        { label: 'Pending', data: mOpen, backgroundColor: '#2563eb', borderRadius: 4 },
        { label: 'Covered', data: mCompleted, backgroundColor: '#10b981', borderRadius: 4 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { ticks: { color: textColor, font: { size: 11 } }, grid: { display: false } },
        y: { ticks: { color: textColor, stepSize: 1, font: { size: 11 } }, grid: { color: 'rgba(148,163,184,0.15)' } }
      },
      plugins: {
        legend: { labels: { color: textColor, font: { size: 11 }, boxWidth: 12 } }
      }
    }
  });
}

// ============================================================================
// TAB 2: PROJECTS
// ============================================================================
function getFilteredProjects() {
  const search = (document.getElementById('filter-project-search')?.value || '').toLowerCase();
  const statusId = document.getElementById('filter-project-status')?.value || '';
  const priorityId = document.getElementById('filter-project-priority')?.value || '';
  const userId = document.getElementById('filter-project-user')?.value || '';

  return state.projects.filter(p => {
    if (statusId && String(p.status_id) !== String(statusId)) return false;
    if (priorityId && String(p.priority_id) !== String(priorityId)) return false;
    if (userId && !(p.user_ids || []).includes(Number(userId))) return false;
    if (search) {
      const hay = `${p.title} ${stripHtml(p.description)} ${p.workspace_title}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

window.setProjectViewMode = function(mode, rerender = true) {
  state.projectViewMode = mode;
  localStorage.setItem('ceo_proj_view', mode);

  ['table', 'cards', 'kanban'].forEach(m => {
    const viewEl = document.getElementById(`projects-view-${m}`);
    const btnEl = document.getElementById(`proj-view-btn-${m}`);
    if (m === mode) {
      viewEl?.classList.remove('hidden');
      if (btnEl) btnEl.className = 'px-2.5 py-1.5 bg-blue-600 text-white font-medium';
    } else {
      viewEl?.classList.add('hidden');
      if (btnEl) btnEl.className = 'px-2.5 py-1.5 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50';
    }
  });

  if (rerender) renderProjectsViews();
};

function getCardUrgencyStyle(dueDateVal, statusTitle, completionPct = 0) {
  const isDone = String(statusTitle || '').toLowerCase().includes('complete') || Number(completionPct) === 100;
  if (isDone || !dueDateVal) {
    return {
      cardCls: 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700',
      badgeHtml: '',
      dueTextCls: 'text-slate-500 dark:text-slate-400'
    };
  }
  const dueStr = String(dueDateVal).substring(0, 10);
  const todayStr = localDateStr(new Date());
  if (dueStr < todayStr) {
    // OVERDUE -> Dark Red Highlight
    return {
      cardCls: 'bg-red-100/90 dark:bg-red-950/70 border-red-600 dark:border-red-600 border-l-4 border-l-red-700',
      badgeHtml: `<span class="px-1.5 py-0.5 rounded bg-red-700 text-white text-[9px] font-bold tracking-wide uppercase">Overdue</span>`,
      dueTextCls: 'text-red-800 dark:text-red-300 font-bold'
    };
  }
  if (dueStr === todayStr) {
    // DUE TODAY -> Light Red Highlight
    return {
      cardCls: 'bg-red-50/90 dark:bg-red-950/30 border-red-300 dark:border-red-800 border-l-4 border-l-red-400',
      badgeHtml: `<span class="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-300 dark:border-red-700 text-[9px] font-bold tracking-wide uppercase">Due Today</span>`,
      dueTextCls: 'text-red-600 dark:text-red-400 font-bold'
    };
  }
  return {
    cardCls: 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700',
    badgeHtml: '',
    dueTextCls: 'text-slate-500 dark:text-slate-400'
  };
}

function getProjectUrgencyStyle(p, pct = 0) {
  const overdueTasks = Number(p.overdue_tasks_count || 0);
  const dueTodayTasks = Number(p.due_today_tasks_count || 0);
  const baseUrg = getCardUrgencyStyle(p.end_date, p.status_title, pct);

  if (overdueTasks > 0) {
    const overdueBadge = `<span class="px-1.5 py-0.5 rounded bg-red-700 text-white text-[9px] font-bold tracking-wide uppercase">⚠ ${overdueTasks} Overdue ${overdueTasks === 1 ? 'Task' : 'Tasks'}</span>`;
    const dueTodayBadge = dueTodayTasks > 0
      ? `<span class="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-300 dark:border-red-700 text-[9px] font-bold tracking-wide uppercase">${dueTodayTasks} Due Today</span>`
      : '';
    return {
      cardCls: 'bg-red-100/90 dark:bg-red-950/70 border-red-600 dark:border-red-600 border-l-4 border-l-red-700',
      rowCls: 'bg-red-50/80 dark:bg-red-950/30 hover:bg-red-100/70 dark:hover:bg-red-950/50',
      badgeHtml: overdueBadge + (dueTodayBadge ? ' ' + dueTodayBadge : ''),
      dueTextCls: 'text-red-800 dark:text-red-300 font-bold'
    };
  }

  if (baseUrg.badgeHtml && baseUrg.badgeHtml.includes('Overdue')) {
    return {
      ...baseUrg,
      rowCls: 'bg-red-50/80 dark:bg-red-950/30 hover:bg-red-100/70 dark:hover:bg-red-950/50'
    };
  }

  if (dueTodayTasks > 0) {
    return {
      cardCls: 'bg-red-50/90 dark:bg-red-950/30 border-red-300 dark:border-red-800 border-l-4 border-l-red-400',
      rowCls: 'bg-red-50/40 dark:bg-red-950/20 hover:bg-red-50/80 dark:hover:bg-red-950/30',
      badgeHtml: `<span class="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-300 dark:border-red-700 text-[9px] font-bold tracking-wide uppercase">${dueTodayTasks} Due Today</span>`,
      dueTextCls: 'text-red-600 dark:text-red-400 font-bold'
    };
  }

  if (baseUrg.badgeHtml && baseUrg.badgeHtml.includes('Due Today')) {
    return {
      ...baseUrg,
      rowCls: 'bg-red-50/40 dark:bg-red-950/20 hover:bg-red-50/80 dark:hover:bg-red-950/30'
    };
  }

  return {
    ...baseUrg,
    rowCls: 'hover:bg-slate-50 dark:hover:bg-slate-700/40'
  };
}

function renderProjectsViews() {
  const filtered = getFilteredProjects();

  const tbody = document.getElementById('projects-table-tbody');
  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-8 text-center text-slate-400">No matching projects found.</td></tr>`;
  } else {
    tbody.innerHTML = filtered.map(p => {
      const totalT = Number(p.tasks_count || 0);
      const compT = Number(p.completed_tasks_count || 0);
      const pct = totalT > 0 ? Math.round((compT / totalT) * 100) : 0;
      const desc = stripHtml(p.description);
      const urg = getProjectUrgencyStyle(p, pct);
      const teamPills = (p.users || []).map(u =>
        `<span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">${u.first_name}</span>`
      ).join(' ');

      const statusOpts = state.meta.statuses.map(s =>
        `<option value="${s.id}" ${Number(s.id) === Number(p.status_id) ? 'selected' : ''}>${s.title}</option>`
      ).join('');

      return `
        <tr class="${urg.rowCls} transition">
          <td class="py-3.5 px-4 max-w-xs">
            <div class="flex items-center gap-2 flex-wrap">
              <button onclick="toggleProjectFavorite(${p.id})" class="${p.is_favorite ? 'text-amber-500' : 'text-slate-300 hover:text-amber-400'}" title="Pin / Favorite">
                ★
              </button>
              <button onclick="openProjectDetailModal(${p.id})" class="font-bold text-slate-900 dark:text-white hover:text-blue-600 text-left text-sm">
                ${p.title}
              </button>
              ${urg.badgeHtml}
            </div>
            ${desc ? `<p class="text-[11px] text-slate-500 line-clamp-1 mt-0.5 pl-5">${desc}</p>` : ''}
          </td>
          <td class="py-3.5 px-3">
            <span class="px-2 py-1 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">
              ${p.workspace_title || `WS #${p.workspace_id}`}
            </span>
          </td>
          <td class="py-3.5 px-3">
            <select onchange="quickUpdateProjectStatus(${p.id}, this.value)"
              class="px-2 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-xs font-medium">
              ${statusOpts}
            </select>
          </td>
          <td class="py-3.5 px-3">
            <span class="px-2 py-0.5 rounded text-[11px] font-medium border ${badgeClass(p.priority_color)}">
              ${p.priority_title || 'Normal'}
            </span>
          </td>
          <td class="py-3.5 px-3">
            <div class="flex flex-wrap gap-1">${teamPills || '<span class="text-slate-400">Unassigned</span>'}</div>
          </td>
          <td class="py-3.5 px-3 min-w-[125px]">
            <div class="flex items-center justify-between text-[11px] mb-1">
              <span class="text-slate-600 dark:text-slate-300">${compT}/${totalT} tasks</span>
              <span class="font-semibold">${pct}%</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div class="h-full bg-blue-600" style="width:${pct}%"></div>
            </div>
          </td>
          <td class="py-3.5 px-3 text-[11px] text-slate-500 font-mono">
            <div>Start: ${formatDate(p.start_date)}</div>
            <div>End: ${formatDate(p.end_date)}</div>
          </td>
          <td class="py-3.5 px-4 text-right whitespace-nowrap space-x-1">
            <button onclick="openProjectDetailModal(${p.id})" class="px-2.5 py-1 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 hover:bg-blue-100 border border-blue-200 dark:border-blue-800 text-[11px] font-semibold">
              View Project (${p.tasks_count || 0}T / ${p.comments_count || 0}💬)
            </button>
            <button onclick="openTaskModal(null, ${p.id})" class="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-200 text-[11px] font-medium">
              + Task
            </button>
            <button onclick="openProjectModal(${p.id})" class="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">
              Edit
            </button>
            <button onclick="duplicateProject(${p.id})" title="Duplicate Project" class="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 text-slate-600 text-[11px]">
              Copy
            </button>
            <button onclick="deleteProject(${p.id})" class="px-2 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 text-[11px]">
              Del
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }

  const cardsContainer = document.getElementById('projects-view-cards');
  cardsContainer.innerHTML = filtered.map(p => {
    const totalT = Number(p.tasks_count || 0);
    const compT = Number(p.completed_tasks_count || 0);
    const pct = totalT > 0 ? Math.round((compT / totalT) * 100) : 0;
    const desc = stripHtml(p.description);
    const urg = getProjectUrgencyStyle(p, pct);
    const teamPills = (p.users || []).map(u =>
      `<span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px]">${u.first_name}</span>`
    ).join(' ');

    return `
      <div class="p-5 rounded-xl border shadow-sm flex flex-col justify-between space-y-4 ${urg.cardCls}">
        <div>
          <div class="flex items-start justify-between gap-2 mb-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">${p.workspace_title || ''}</span>
              ${urg.badgeHtml}
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="px-2 py-0.5 rounded text-[10px] font-medium border ${badgeClass(p.status_color)}">${p.status_title || 'Status'}</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-medium border ${badgeClass(p.priority_color)}">${p.priority_title || 'Normal'}</span>
            </div>
          </div>
          <button onclick="openProjectDetailModal(${p.id})" class="text-sm font-bold text-slate-900 dark:text-white hover:text-blue-600 text-left block">
            ${p.title}
          </button>
          ${desc ? `<p class="text-xs text-slate-500 line-clamp-2 mt-1">${desc}</p>` : ''}
        </div>

        <div class="space-y-3">
          <div>
            <div class="flex justify-between text-xs mb-1">
              <span class="text-slate-500">Tasks Covered: ${compT}/${totalT}</span>
              <span class="font-semibold">${pct}%</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div class="h-full bg-blue-600" style="width:${pct}%"></div>
            </div>
          </div>

          <div class="flex flex-wrap gap-1">${teamPills || '<span class="text-xs text-slate-400">No members assigned</span>'}</div>

          <div class="pt-3 border-t border-slate-200/70 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono">
              <span class="text-slate-500">Start: <strong class="text-slate-700 dark:text-slate-200">${formatDate(p.start_date)}</strong></span>
              <span class="${urg.dueTextCls}">End: <strong>${formatDate(p.end_date)}</strong></span>
            </div>
            <div class="space-x-1 shrink-0">
              <button onclick="openTaskModal(null, ${p.id})" class="px-2.5 py-1 rounded bg-blue-50 text-blue-700 font-medium">+ Task</button>
              <button onclick="openProjectModal(${p.id})" class="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 font-medium">Edit</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }).join('');

  const kanbanContainer = document.getElementById('projects-view-kanban');
  kanbanContainer.innerHTML = state.meta.statuses.map(st => {
    const colProjects = filtered.filter(p => Number(p.status_id) === Number(st.id));
    return `
      <div class="min-w-[275px] flex-1 max-w-[340px] shrink-0 bg-slate-100/80 dark:bg-slate-800/60 rounded-xl p-3.5 border border-slate-200 dark:border-slate-700">
        <div class="flex items-center justify-between mb-3 px-1">
          <span class="px-2.5 py-0.5 rounded text-xs font-semibold border ${badgeClass(st.color)}">${st.title}</span>
          <span class="text-xs font-bold text-slate-500">${colProjects.length}</span>
        </div>
        <div class="space-y-2.5">
          ${colProjects.map(p => {
            const totalT = Number(p.tasks_count || 0);
            const compT = Number(p.completed_tasks_count || 0);
            const pct = totalT > 0 ? Math.round((compT / totalT) * 100) : 0;
            const urg = getProjectUrgencyStyle(p, pct);
            return `
              <div class="p-3.5 rounded-lg border shadow-xs space-y-2 ${urg.cardCls}">
                <div class="flex items-start justify-between gap-2">
                  <button onclick="openProjectDetailModal(${p.id})" class="font-semibold text-xs text-slate-900 dark:text-white hover:text-blue-600 text-left">
                    ${p.title}
                  </button>
                  <span class="px-1.5 py-0.5 rounded text-[10px] border shrink-0 ${badgeClass(p.priority_color)}">${p.priority_title || 'Normal'}</span>
                </div>
                ${urg.badgeHtml ? `<div class="flex flex-wrap items-center gap-1">${urg.badgeHtml}</div>` : ''}
                <div class="flex items-center justify-between text-[10px] font-mono text-slate-500">
                  <span>Start: ${formatDate(p.start_date)}</span>
                  <span class="${urg.dueTextCls}">End: ${formatDate(p.end_date)}</span>
                </div>
                <div class="flex items-center justify-between text-[11px] text-slate-500 pt-1 border-t border-slate-200/60 dark:border-slate-700">
                  <span>${compT}/${totalT} tasks (${pct}%)</span>
                  <button onclick="openProjectModal(${p.id})" class="text-blue-600 hover:underline">Edit</button>
                </div>
              </div>
            `;
          }).join('') || `<p class="text-xs text-slate-400 text-center py-4">No projects</p>`}
        </div>
      </div>
    `;
  }).join('');
}

window.quickUpdateProjectStatus = async function(projectId, newStatusId) {
  try {
    await apiFetch(`/api/projects/${projectId}`, {
      method: 'PUT',
      body: JSON.stringify({ status_id: Number(newStatusId) })
    });
    showToast(`Project #${projectId} status updated`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.toggleProjectFavorite = async function(projectId) {
  try {
    await apiFetch(`/api/projects/${projectId}/favorite`, { method: 'POST' });
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.duplicateProject = async function(projectId) {
  try {
    await apiFetch(`/api/projects/${projectId}/duplicate`, { method: 'POST', body: JSON.stringify({}) });
    showToast(`Project #${projectId} duplicated`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ============================================================================
// TAB 3: TASKS & TIME SLOTS
// ============================================================================
function getFilteredTasks() {
  const search = (document.getElementById('filter-task-search')?.value || '').toLowerCase();
  const projectId = document.getElementById('filter-task-project')?.value || '';
  const statusId = document.getElementById('filter-task-status')?.value || '';
  const priorityId = document.getElementById('filter-task-priority')?.value || '';
  const userId = document.getElementById('filter-task-user')?.value || '';

  return state.tasks.filter(t => {
    if (projectId && String(t.project_id) !== String(projectId)) return false;
    if (statusId && String(t.status_id) !== String(statusId)) return false;
    if (priorityId && String(t.priority_id) !== String(priorityId)) return false;
    if (userId && !(t.user_ids || []).includes(Number(userId))) return false;
    if (search) {
      const hay = `${t.title} ${stripHtml(t.description)} ${t.project_title}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

window.setTaskViewMode = function(mode, rerender = true) {
  state.taskViewMode = mode;
  localStorage.setItem('ceo_task_view', mode);

  ['table', 'kanban'].forEach(m => {
    const viewEl = document.getElementById(`tasks-view-${m}`);
    const btnEl = document.getElementById(`task-view-btn-${m}`);
    if (m === mode) {
      viewEl?.classList.remove('hidden');
      if (btnEl) btnEl.className = 'px-2.5 py-1.5 bg-blue-600 text-white font-medium';
    } else {
      viewEl?.classList.add('hidden');
      if (btnEl) btnEl.className = 'px-2.5 py-1.5 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50';
    }
  });

  if (rerender) renderTasksViews();
};

function renderTasksViews() {
  const filtered = getFilteredTasks();

  const tbody = document.getElementById('tasks-table-tbody');
  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-8 text-center text-slate-400">No matching tasks found.</td></tr>`;
  } else {
    tbody.innerHTML = filtered.map(t => {
      const desc = stripHtml(t.description);
      const overdue = isDateOverdue(t.due_date, t.status_title, t.completion_percentage);
      const userPills = (t.users || []).map(u =>
        `<span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">${u.first_name}</span>`
      ).join(' ');

      const statusOpts = state.meta.statuses.map(s =>
        `<option value="${s.id}" ${Number(s.id) === Number(t.status_id) ? 'selected' : ''}>${s.title}</option>`
      ).join('');

      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
          <td class="py-3.5 px-4 max-w-xs">
            <div class="flex items-center gap-1.5">
              ${t.parent_id ? `<span class="px-1.5 py-0.2 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 text-[10px] font-semibold">Subtask</span>` : ''}
              <button onclick="openDiscussionModal('task', ${t.id})" class="font-bold text-slate-900 dark:text-white hover:text-blue-600 text-left text-sm">
                ${t.title}
              </button>
            </div>
            ${t.parent_task_title ? `<div class="text-[10px] text-slate-400">Parent: ${t.parent_task_title}</div>` : ''}
            ${desc ? `<p class="text-[11px] text-slate-500 line-clamp-1 mt-0.5">${desc}</p>` : ''}
            <div class="flex items-center gap-2 mt-1 text-[10px] text-slate-500">
              ${Number(t.subtasks_count) > 0 ? `<span class="px-1.5 py-0.2 rounded bg-blue-50 text-blue-700 font-semibold">📋 ${t.completed_subtasks_count || 0}/${t.subtasks_count} Subtasks</span>` : ''}
              ${Number(t.comments_count) > 0 ? `<span class="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-700 font-semibold">💬 ${t.comments_count}</span>` : ''}
            </div>
          </td>
          <td class="py-3.5 px-3">
            <button onclick="openProjectDetailModal(${t.project_id})" class="font-medium text-blue-600 dark:text-blue-400 hover:underline text-left">
              ${t.project_title || `Project #${t.project_id}`}
            </button>
          </td>
          <td class="py-3.5 px-3 whitespace-nowrap">
            ${formatTimeSlotBadge(t.start_time, t.end_time)}
            <div class="flex items-center gap-2 mt-1">
              ${t.is_recurring ? `<span class="text-[10px] font-semibold text-emerald-600">🔁 Repeats ${t.recurring_frequency}</span>` : ''}
              ${t.has_reminder ? `<span class="text-[10px] font-semibold text-amber-600">⏰ Reminder ${formatTime12h(t.reminder_time)}</span>` : ''}
            </div>
          </td>
          <td class="py-3.5 px-3">
            <select onchange="quickUpdateTaskStatus(${t.id}, this.value)"
              class="px-2 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-xs font-medium">
              ${statusOpts}
            </select>
          </td>
          <td class="py-3.5 px-3">
            <span class="px-2 py-0.5 rounded text-[11px] font-medium border ${badgeClass(t.priority_color)}">
              ${t.priority_title || 'Normal'}
            </span>
          </td>
          <td class="py-3.5 px-3">
            <div class="flex flex-wrap gap-1">${userPills || '<span class="text-slate-400">Unassigned</span>'}</div>
          </td>
          <td class="py-3.5 px-3 font-mono text-[11px] ${overdue ? 'text-red-600 font-bold' : 'text-slate-500'}">
            ${formatDate(t.due_date)}
          </td>
          <td class="py-3.5 px-4 text-right whitespace-nowrap space-x-1">
            <button onclick="openDiscussionModal('task', ${t.id})"
              class="px-2.5 py-1 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 hover:bg-blue-100 border border-blue-200 dark:border-blue-800 text-[11px] font-semibold">
              View Task (${t.subtasks_count || 0}Sub / ${t.comments_count || 0}💬)
            </button>
            <button onclick="openTaskModal(${t.id})"
              class="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">
              Edit
            </button>
            <button onclick="deleteTask(${t.id})"
              class="px-2 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 text-[11px]">
              Delete
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }

  const kanbanContainer = document.getElementById('tasks-view-kanban');
  const KANBAN_PAGE_SIZE = 10;
  state.kanbanColLimits = state.kanbanColLimits || {};

  // Preserve scroll positions per column & horizontal board scroll on re-render
  const prevBoardScrollLeft = kanbanContainer.scrollLeft || 0;
  const prevColScrolls = {};
  kanbanContainer.querySelectorAll('[data-kanban-col-scroll]').forEach(el => {
    prevColScrolls[el.dataset.kanbanColScroll] = el.scrollTop || 0;
  });

  kanbanContainer.innerHTML = state.meta.statuses.map(st => {
    const colTasks = filtered.filter(t => Number(t.status_id) === Number(st.id));
    const limit = state.kanbanColLimits[st.id] || KANBAN_PAGE_SIZE;
    const visibleTasks = colTasks.slice(0, limit);
    const remaining = Math.max(0, colTasks.length - visibleTasks.length);
    const nextBatch = Math.min(KANBAN_PAGE_SIZE, remaining);

    return `
      <div class="w-[295px] sm:w-[305px] shrink-0 h-full flex flex-col bg-slate-100/80 dark:bg-slate-800/60 rounded-xl p-3 border border-slate-200 dark:border-slate-700">
        <div class="flex items-center justify-between mb-2.5 px-1 pb-2 border-b border-slate-200/70 dark:border-slate-700/70 shrink-0">
          <span class="px-2.5 py-0.5 rounded text-xs font-semibold border ${badgeClass(st.color)}">${st.title}</span>
          <span class="text-[11px] font-bold text-slate-500">
            ${remaining > 0 ? `<span class="text-blue-600 dark:text-blue-400">${visibleTasks.length}</span> / ${colTasks.length}` : colTasks.length}
          </span>
        </div>
        <div data-kanban-col-scroll="${st.id}" class="flex-1 min-h-0 overflow-y-auto custom-scrollbar pr-1 space-y-2.5">
          ${visibleTasks.map(t => {
            const userNames = (t.users || []).map(u => u.first_name).join(', ');
            const urg = getCardUrgencyStyle(t.due_date, t.status_title, t.completion_percentage);
            return `
              <div class="p-3 rounded-lg border shadow-xs space-y-2 ${urg.cardCls}">
                <div class="flex items-start justify-between gap-2">
                  <button onclick="openDiscussionModal('task', ${t.id})" class="font-semibold text-xs text-slate-900 dark:text-white hover:text-blue-600 text-left">
                    ${t.title}
                  </button>
                  <div class="flex items-center gap-1 shrink-0">
                    ${urg.badgeHtml}
                    <span class="px-1.5 py-0.5 rounded text-[10px] border ${badgeClass(t.priority_color)}">${t.priority_title || 'Normal'}</span>
                  </div>
                </div>
                <div>${formatTimeSlotBadge(t.start_time, t.end_time)}</div>
                <div class="text-[11px] text-blue-600 dark:text-blue-400 font-medium">${t.project_title || ''}</div>
                <div class="flex flex-wrap items-center justify-between gap-1 text-[10px] font-mono pt-1 border-t border-slate-200/60 dark:border-slate-700">
                  <span class="text-slate-500 dark:text-slate-400">Start: <strong class="text-slate-700 dark:text-slate-200">${formatDate(t.start_date)}</strong></span>
                  <span class="${urg.dueTextCls}">End: <strong>${formatDate(t.due_date)}</strong></span>
                </div>
                <div class="flex items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span class="truncate">${userNames || 'Unassigned'}</span>
                  <div class="flex items-center gap-1.5 shrink-0">
                    ${buildCompletionPercentSelect(t.id, Number(t.completion_percentage || (String(t.status_title || '').toLowerCase().includes('complete') ? 100 : 0)))}
                    <button onclick="openTaskModal(${t.id})" class="text-[10px] text-blue-600 hover:underline font-semibold">Edit</button>
                  </div>
                </div>
              </div>
            `;
          }).join('') || `<p class="text-xs text-slate-400 text-center py-6">No tasks</p>`}
          ${remaining > 0 ? `
            <div class="pt-1 pb-1 flex items-center gap-1.5">
              <button type="button" onclick="loadMoreKanbanCol(${st.id})"
                class="flex-1 py-2 px-3 rounded-lg bg-white dark:bg-slate-900 hover:bg-blue-50 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-600 text-[11px] font-semibold text-blue-600 dark:text-blue-400 transition">
                Load More (+${nextBatch} of ${remaining} left)
              </button>
              <button type="button" onclick="showAllKanbanCol(${st.id}, ${colTasks.length})"
                class="py-2 px-2.5 rounded-lg bg-slate-200/70 dark:bg-slate-700/70 hover:bg-slate-200 dark:hover:bg-slate-700 text-[10px] font-semibold text-slate-600 dark:text-slate-300 transition whitespace-nowrap">
                All
              </button>
            </div>
          ` : (colTasks.length > KANBAN_PAGE_SIZE ? `
            <div class="pt-1 pb-1 text-center">
              <button type="button" onclick="collapseKanbanCol(${st.id})"
                class="text-[10px] font-semibold text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
                ↑ Show fewer (top ${KANBAN_PAGE_SIZE})
              </button>
            </div>
          ` : '')}
        </div>
      </div>
    `;
  }).join('');

  kanbanContainer.scrollLeft = prevBoardScrollLeft;
  kanbanContainer.querySelectorAll('[data-kanban-col-scroll]').forEach(el => {
    const savedTop = prevColScrolls[el.dataset.kanbanColScroll];
    if (savedTop) el.scrollTop = savedTop;
  });
}

window.loadMoreKanbanCol = function(statusId) {
  state.kanbanColLimits = state.kanbanColLimits || {};
  state.kanbanColLimits[statusId] = (state.kanbanColLimits[statusId] || 10) + 10;
  renderTasksTable();
};

window.showAllKanbanCol = function(statusId, totalCount) {
  state.kanbanColLimits = state.kanbanColLimits || {};
  state.kanbanColLimits[statusId] = Math.max(totalCount || 500, 500);
  renderTasksTable();
};

window.collapseKanbanCol = function(statusId) {
  state.kanbanColLimits = state.kanbanColLimits || {};
  state.kanbanColLimits[statusId] = 10;
  renderTasksTable();
};

window.quickUpdateTaskStatus = async function(taskId, newStatusId) {
  try {
    const task = state.tasks.find(t => Number(t.id) === Number(taskId));
    const st = state.meta.statuses.find(s => Number(s.id) === Number(newStatusId));
    const isCompleted = st && st.title.toLowerCase().includes('complete');
    await apiFetch(`/api/tasks/${taskId}`, {
      method: 'PUT',
      body: JSON.stringify({
        status_id: Number(newStatusId),
        completion_percentage: isCompleted ? 100 : (task?.completion_percentage || 0)
      })
    });
    showToast(`Task status updated to ${st ? st.title : 'new status'}`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.quickUpdateTaskCompletion = async function(taskId, newPct) {
  try {
    const pct = Math.max(0, Math.min(100, Number(newPct) || 0));
    const task = state.tasks.find(t => Number(t.id) === Number(taskId));
    const payload = { completion_percentage: pct };

    // Auto-sync status when 100% (Completed) or 10-90% from Planned (In Progress)
    if (pct === 100) {
      const compSt = state.meta.statuses.find(s => s.title.toLowerCase().includes('complete'));
      if (compSt) payload.status_id = Number(compSt.id);
    } else if (pct > 0 && task && String(task.status_title || '').toLowerCase().includes('plan')) {
      const progSt = state.meta.statuses.find(s => s.title.toLowerCase().includes('progress'));
      if (progSt) payload.status_id = Number(progSt.id);
    }

    await apiFetch(`/api/tasks/${taskId}`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    showToast(`Task progress updated to ${pct}%`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function buildCompletionPercentSelect(taskId, currentPct, onAfterJs = '') {
  const val = Number(currentPct || 0);
  const presets = [0, 10, 25, 50, 75, 90, 100];
  if (!presets.includes(val)) presets.push(val);
  presets.sort((a, b) => a - b);
  const opts = presets.map(v => `<option value="${v}" ${v === val ? 'selected' : ''}>${v}%</option>`).join('');
  const barColor = val === 100 ? 'bg-emerald-500' : (val >= 50 ? 'bg-blue-600' : 'bg-amber-500');
  return `
    <div class="flex items-center gap-1.5">
      <select onchange="quickUpdateTaskCompletion(${taskId}, this.value)${onAfterJs}"
        class="px-1.5 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-[11px] font-bold ${val === 100 ? 'text-emerald-600' : 'text-blue-700 dark:text-blue-300'}">
        ${opts}
      </select>
      <div class="w-10 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden hidden sm:block">
        <div class="h-full ${barColor}" style="width:${val}%"></div>
      </div>
    </div>
  `;
}

// ============================================================================
// TAB 4: MEETINGS, ATTENDANCE, MINUTES OF MEETING (MoM) & MONTHLY REPORT
// ============================================================================
let currentMomAttendanceMap = {};
let lastMonthlyReportData = null;

let currentMomGuestAttendanceMap = {};
let currentMomGuests = [];
let draftMeetingGuests = [];
let weeklyCalendarOffsetDays = 0;
state.meetingsTabMode = state.meetingsTabMode || 'calendar';

window.setMeetingsTabMode = function(mode) {
  state.meetingsTabMode = mode;
  updatePageAddress();
  const views = {
    calendar: ['meetings-subview-calendar', 'btn-meetings-view-calendar'],
    availability: ['meetings-subview-availability', 'btn-meetings-view-availability'],
    list: ['meetings-subview-list', 'btn-meetings-view-list'],
    report: ['meetings-subview-report', 'btn-meetings-view-report']
  };
  Object.entries(views).forEach(([key, [viewId, btnId]]) => {
    const v = document.getElementById(viewId);
    const b = document.getElementById(btnId);
    const active = key === mode;
    if (v) v.classList.toggle('hidden', !active);
    if (b) b.className = active
      ? 'px-3 py-1.5 rounded-md bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs whitespace-nowrap'
      : 'px-3 py-1.5 rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900 whitespace-nowrap';
  });

  // Hide recurring rules strip on Monthly Report so the executive brief sits right at the top
  const recBox = document.getElementById('meetings-recurring-rules-box');
  if (recBox) {
    const hasActiveRules = (state.meetingRecurringRules || []).some(r => r.is_active);
    recBox.classList.toggle('hidden', mode === 'report' || !hasActiveRules);
  }

  if (mode === 'report') {
    const monthInput = document.getElementById('mom-report-month');
    if (monthInput && !monthInput.value) monthInput.value = new Date().toISOString().substring(0, 7);
    setMonthlyReportSection(state.monthlyReportSection || 'ai');
    loadMonthlyMeetingReport();
  } else if (mode === 'calendar') {
    renderWeeklyMeetingsCalendar();
  } else if (mode === 'availability') {
    const dInput = document.getElementById('avail-date-input');
    if (dInput && !dInput.value) dInput.value = localDateStr(new Date());
    loadTeamAvailability();
  }
};

window.setMonthlyReportSection = function(section) {
  const valid = ['ai', 'attendance', 'ledger', 'all'];
  const target = valid.includes(section) ? section : 'ai';
  state.monthlyReportSection = target;

  const panels = {
    ai: document.getElementById('mom-ai-brief-card'),
    attendance: document.getElementById('report-section-attendance'),
    ledger: document.getElementById('report-section-ledger')
  };
  Object.entries(panels).forEach(([key, el]) => {
    if (!el) return;
    const show = target === 'all' || target === key;
    el.classList.toggle('hidden', !show);
  });

  const activeCls = 'px-3 py-1.5 rounded-lg text-xs font-semibold transition bg-indigo-600 text-white shadow-xs';
  const inactiveCls = 'px-3 py-1.5 rounded-lg text-xs font-semibold transition text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700';
  valid.forEach(k => {
    const btn = document.getElementById(`rep-subtab-btn-${k}`);
    if (btn) btn.className = k === target ? activeCls : inactiveCls;
  });
};

// ============================================================================
// TEAM AVAILABILITY & BOOKING MATRIX (FREE / BOOKED + ICS FEEDS)
// ============================================================================
let lastAvailabilityData = null;

window.shiftAvailabilityDate = function(deltaDays) {
  const input = document.getElementById('avail-date-input');
  if (!input) return;
  if (deltaDays === 0 || !input.value) {
    input.value = localDateStr(new Date());
  } else {
    const dt = new Date(input.value + 'T12:00:00Z');
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    input.value = dt.toISOString().substring(0, 10);
  }
  loadTeamAvailability();
};

window.loadTeamAvailability = async function() {
  const input = document.getElementById('avail-date-input');
  const tbody = document.getElementById('avail-matrix-tbody');
  if (!tbody) return;
  const dateStr = (input && input.value) ? input.value : localDateStr(new Date());
  if (input && !input.value) input.value = dateStr;

  tbody.innerHTML = `<tr><td colspan="11" class="py-8 text-center text-slate-400">Loading team availability for ${dateStr}...</td></tr>`;
  try {
    const res = await apiFetch(`/api/schedule/availability?date=${encodeURIComponent(dateStr)}&workspace_id=${encodeURIComponent(state.selectedWorkspace)}`);
    lastAvailabilityData = res;

    const gBadge = document.getElementById('avail-gcal-badge');
    if (gBadge) {
      gBadge.textContent = res.googleConnected ? '📅 Google Calendar Live Sync ON' : '📅 Task Manager + .ics Feeds';
      gBadge.className = res.googleConnected
        ? 'px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200'
        : 'px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200';
    }

    const offBanner = document.getElementById('avail-offday-banner');
    if (offBanner) {
      if (res.offDayInfo && res.offDayInfo.isOff) {
        offBanner.textContent = `🏖 ${dateStr} is marked as ${res.offDayInfo.label} (Non-Working Day).`;
        offBanner.classList.remove('hidden');
      } else {
        offBanner.classList.add('hidden');
      }
    }

    const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18]; // 9 AM – 7 PM
    const rows = res.schedule || [];
    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="11" class="py-8 text-center text-slate-400">No active team members found.</td></tr>`;
      return;
    }

    const toMins = (hhmm) => {
      const [h, m] = String(hhmm || '00:00').split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };

    tbody.innerHTML = rows.map(member => {
      const cells = hours.map(hr => {
        const slotStart = hr * 60;
        const slotEnd = (hr + 1) * 60;
        const overlapping = (member.blocks || []).filter(b => toMins(b.start_time) < slotEnd && toMins(b.end_time) > slotStart);
        if (overlapping.length === 0) {
          return `
            <td class="p-1.5 text-center border-l border-slate-100 dark:border-slate-700/60">
              <button type="button" onclick="bookAvailableSlot(${member.user_id}, '${dateStr}', ${hr})"
                title="Free ${hr}:00–${hr + 1}:00 • Click to book a meeting with ${escapeHtml(member.name)}"
                class="w-full py-2 rounded-lg bg-emerald-50/70 hover:bg-emerald-100 dark:bg-emerald-950/20 dark:hover:bg-emerald-900/40 border border-emerald-200/80 dark:border-emerald-800/50 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold transition">
                Free
              </button>
            </td>
          `;
        }
        const b = overlapping.find(x => x.type !== 'break') || overlapping[0];
        const cls = b.type === 'break'
          ? 'bg-slate-500 text-white cursor-default'
          : b.type === 'meeting'
          ? 'bg-emerald-600 text-white hover:bg-emerald-700'
          : (b.type === 'google'
            ? 'bg-purple-600 text-white'
            : 'bg-blue-600 text-white hover:bg-blue-700');
        const clickAttr = b.type === 'meeting'
          ? `onclick="openMeetingMomModal(${b.id})"`
          : (b.type === 'task' ? `onclick="openDiscussionModal('task', ${b.id})"` : '');
        return `
          <td class="p-1.5 border-l border-slate-100 dark:border-slate-700/60">
            <button type="button" ${clickAttr}
              title="${escapeHtml(b.title)} (${formatTime12h(b.start_time)} – ${formatTime12h(b.end_time)})"
              class="w-full px-1.5 py-1.5 rounded-lg text-left text-[10px] font-bold leading-tight truncate ${cls}">
              <div class="truncate">${b.type === 'break' ? '☕ ' : ''}${escapeHtml(b.title)}</div>
              <div class="text-[9px] opacity-85 font-mono">${formatTime12h(b.start_time)}</div>
            </button>
          </td>
        `;
      }).join('');

      const bookedCount = (member.blocks || []).filter(b => b.type !== 'break').length;
      const breakCount = (member.blocks || []).length - bookedCount;
      return `
        <tr class="hover:bg-slate-50/50 dark:hover:bg-slate-700/20">
          <td class="py-2.5 px-4 sticky left-0 bg-white dark:bg-slate-800 z-10 border-r border-slate-200 dark:border-slate-700">
            <div class="font-bold text-slate-900 dark:text-white">${escapeHtml(member.name)}</div>
            <div class="text-[10px] text-slate-400">${bookedCount > 0 ? `${bookedCount} booked slot(s)` : (breakCount ? 'No bookings' : 'Fully available')}${breakCount ? ` • ☕ ${breakCount} break(s)` : ''}</div>
          </td>
          ${cells}
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="11" class="py-6 text-center text-red-500">${escapeHtml(err.message)}</td></tr>`;
  }
};

window.bookAvailableSlot = function(userId, dateStr, startHour) {
  openMeetingModal('individual');
  document.getElementById('mt-date').value = dateStr;
  document.getElementById('mt-start-time').value = `${String(startHour).padStart(2, '0')}:00`;
  document.getElementById('mt-end-time').value = `${String(startHour + 1).padStart(2, '0')}:00`;
  const preIds = [...new Set([Number(state.user?.id), Number(userId)].filter(Boolean))];
  renderAvatarChipCheckboxes('mt-users-checkboxes', 'mt_user_ids', preIds);
  updateMeetingNextSlotPreview();
};

window.copyCalendarFeedUrl = async function(which) {
  if (!lastAvailabilityData) {
    showToast('Open Team Availability first to load your feed URL.', 'error');
    return;
  }
  const url = which === 'company' ? lastAvailabilityData.companyFeedUrl : lastAvailabilityData.myFeedUrl;
  try {
    await navigator.clipboard.writeText(url);
    showToast(`Copied ${which === 'company' ? 'Full Team' : 'Personal'} Calendar Feed URL! Paste in Google Calendar → Other Calendars → From URL.`);
  } catch {
    prompt('Copy this live .ics Calendar Feed URL:', url);
  }
};

// ============================================================================
// WEEKLY MEETING CALENDAR (Whole week — upcoming meetings in grey)
// ============================================================================
function localDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

window.shiftWeeklyCalendar = function(days) {
  weeklyCalendarOffsetDays = days === 0 ? 0 : weeklyCalendarOffsetDays + days;
  renderWeeklyMeetingsCalendar();
};

const CALENDAR_STATUS = {
  now: ['Happening now', 'bg-emerald-500', 'text-emerald-700 dark:text-emerald-300'],
  today: ['Today', 'bg-emerald-500', 'text-emerald-700 dark:text-emerald-300'],
  upcoming: ['Upcoming', 'bg-slate-400', 'text-slate-600 dark:text-slate-300'],
  needs_mom: ['MoM needed', 'bg-rose-500', 'text-rose-700 dark:text-rose-300'],
  done: ['Done', 'bg-blue-500', 'text-blue-700 dark:text-blue-300'],
  postponed: ['Postponed', 'bg-amber-500', 'text-amber-700 dark:text-amber-300'],
  cancelled: ['Cancelled', 'bg-slate-500', 'text-slate-500 dark:text-slate-400'],
  google: ['Google Calendar', 'bg-purple-500', 'text-purple-700 dark:text-purple-300']
};

function calendarStatusHtml(key) {
  const [label, dot, text] = CALENDAR_STATUS[key];
  return `<div class="flex items-center gap-1.5 text-[11px] font-semibold ${text}"><span class="w-2 h-2 rounded-full ${dot}"></span>${label}</div>`;
}

function getCalendarMeetingStatus(m) {
  if (m.meeting_status === 'cancelled') return 'cancelled';
  if (m.meeting_status === 'completed') return 'done';
  const uae = getUaeNow();
  const now = `${uae.dateStr} ${uae.hhmm}`;
  const start = String(m.start_date_time).substring(0, 16);
  if (String(m.end_date_time).substring(0, 16) <= now) return 'needs_mom';
  if (start <= now) return 'now';
  if (m.meeting_status === 'postponed' || Number(m.postponed_count) > 0) return 'postponed';
  return start.startsWith(uae.dateStr) ? 'today' : 'upcoming';
}

// "9:15 – 9:45 AM"; accepts "HH:MM" or "YYYY-MM-DD HH:MM:SS"
function formatTimeRange(start, end) {
  const toTime = v => formatTime12h(String(v).split(' ').pop().substring(0, 5));
  const s = toTime(start);
  const e = toTime(end);
  return `${s.slice(-2) === e.slice(-2) ? s.slice(0, -3) : s} – ${e}`;
}

// Runs an action from a calendar card. Without an id the card is a repeating meeting that isn't saved yet.
window.runMeetingAction = function(btn, action, id, ruleId, dateStr) {
  if (!id) return openAutoMeeting(btn, ruleId, dateStr, action);
  if (action === 'open') return openMeetingMomModal(id);
  if (action === 'edit') return openMeetingModal('team', id);
  if (action === 'postpone') return openPostponeMeetingModal(id);
  if (action === 'cancel') return openCancelMeetingModal(id);
  return deleteMeeting(id);
};

let closeMeetingMenu = () => {};

window.openMeetingMenu = function(event, btn, status, id, ruleId, dateStr) {
  event.stopPropagation();
  const wasOpen = btn.getAttribute('aria-expanded') === 'true';
  closeMeetingMenu();
  if (wasOpen) return;

  const isOpenMeeting = status !== 'done' && status !== 'cancelled';
  const items = [
    id && status !== 'cancelled' && ['open', 'Attendance & MoM'],
    status !== 'cancelled' && ['edit', 'Edit meeting'],
    isOpenMeeting && ['postpone', 'Postpone'],
    isOpenMeeting && ['cancel', 'Cancel meeting'],
    ['delete', 'Delete']
  ].filter(Boolean);

  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.className = 'fixed z-40 w-44 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 shadow-xl';
  items.forEach(([action, label]) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.textContent = label;
    item.className = `block w-full text-left px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-700 focus:bg-slate-100 dark:focus:bg-slate-700 focus:outline-none ${action === 'delete' ? 'text-red-600 dark:text-red-400' : 'text-slate-700 dark:text-slate-200'}`;
    item.addEventListener('click', () => {
      closeMeetingMenu();
      runMeetingAction(btn, action, id, ruleId, dateStr);
    });
    menu.appendChild(item);
  });
  document.body.appendChild(menu);
  btn.setAttribute('aria-expanded', 'true');

  // Below the button, or above it when there is no room; always inside the window
  const r = btn.getBoundingClientRect();
  const below = r.bottom + 4 + menu.offsetHeight <= window.innerHeight;
  menu.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - 4 - menu.offsetHeight)}px`;
  menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.firstChild.focus({ preventScroll: true });

  const onOutside = e => { if (!menu.contains(e.target)) closeMeetingMenu(); };
  const onScroll = () => closeMeetingMenu();
  const onKey = e => {
    const all = Array.from(menu.children);
    const at = all.indexOf(document.activeElement);
    if (e.key === 'Escape') { closeMeetingMenu(); btn.focus(); }
    else if (e.key === 'Tab') closeMeetingMenu();
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length].focus();
    }
  };
  document.addEventListener('click', onOutside);
  document.addEventListener('keydown', onKey);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll);
  closeMeetingMenu = () => {
    closeMeetingMenu = () => {};
    menu.remove();
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onOutside);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll);
  };
};

function renderWeeklyMeetingsCalendar() {
  closeMeetingMenu();
  const grid = document.getElementById('weekly-meetings-calendar-grid');
  if (!grid) return;

  const today = new Date();
  const todayStr = localDateStr(today);

  // Week starts Monday
  const base = new Date(today);
  base.setDate(base.getDate() + weeklyCalendarOffsetDays);
  const dow = (base.getDay() + 6) % 7;
  const monday = new Date(base); monday.setDate(base.getDate() - dow);

  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday); d.setDate(monday.getDate() + i);
    days.push(d);
  }
  const fmt = d => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
  document.getElementById('weekly-calendar-legend').innerHTML =
    ['today', 'upcoming', 'needs_mom', 'done', 'postponed', 'google'].map(calendarStatusHtml).join('');
  const label = document.getElementById('weekly-calendar-range-label');
  if (label) label.textContent = `${fmt(days[0])} – ${fmt(days[6])} ${days[6].getFullYear()}`;

  // Fetch external Google Calendar appointments for this week (cached per week range)
  const weekStartStr = localDateStr(days[0]);
  const weekEndStr = localDateStr(days[6]);
  const weekKey = `${weekStartStr}__${weekEndStr}`;
  state.externalGcalByWeek = state.externalGcalByWeek || {};
  if (!state.externalGcalByWeek[weekKey]) {
    state.externalGcalByWeek[weekKey] = { loading: true, events: [] };
    apiFetch(`/api/schedule/external-events?start=${weekStartStr}&end=${weekEndStr}`)
      .then(res => {
        state.externalGcalByWeek[weekKey] = { loading: false, events: Array.isArray(res.events) ? res.events : [] };
        if (state.meetingsTabMode === 'calendar') renderWeeklyMeetingsCalendar();
      })
      .catch(() => {
        state.externalGcalByWeek[weekKey] = { loading: false, events: [] };
      });
  }
  const externalWeekEvents = state.externalGcalByWeek[weekKey]?.events || [];

  // Team breaks for this week (managers see everyone's, others only their own)
  const breakKey = `${weekKey}__${state.selectedWorkspace}`;
  if (!breaksByWeek[breakKey]) {
    const entry = breaksByWeek[breakKey] = { days: {} };
    apiFetch(`/api/schedule/breaks?start=${weekStartStr}&end=${weekEndStr}&workspace_id=${encodeURIComponent(state.selectedWorkspace)}`)
      .then(res => {
        entry.days = res.days || {};
        if (state.meetingsTabMode === 'calendar') renderWeeklyMeetingsCalendar();
      })
      .catch(err => {
        if (breaksByWeek[breakKey] === entry) delete breaksByWeek[breakKey];
        console.warn('Could not load breaks:', err.message);
      });
  }
  const breakDays = breaksByWeek[breakKey]?.days || {};

  grid.innerHTML = days.map(d => {
    const dStr = localDateStr(d);
    const isToday = dStr === todayStr;
    const isPast = dStr < todayStr;
    const realDayMeetings = (state.meetings || [])
      .filter(m => String(m.start_date_time).substring(0, 10) === dStr);

    // Auto-project active recurring meetings across the whole year (until postponed, deleted, or stopped)
    const projectedDayMeetings = [];
    if (dStr >= todayStr) {
      const existingTitles = new Set(realDayMeetings.map(m => String(m.title || '').trim().toLowerCase()));
      const existingRuleIds = new Set(realDayMeetings.map(m => m.recurring_rule_id).filter(Boolean)); // also catches a renamed occurrence
      const calCfg = state.meta?.holidayCalendar || {};
      const offDays = Array.isArray(calCfg.weekly_off_days) ? calCfg.weekly_off_days.map(Number) : [];
      const holidays = new Set((calCfg.holidays || []).map(h => String(h.date || h).substring(0, 10)));
      const isOffDay = (ds) => Boolean(calCfg.pause_recurring_meetings) &&
        (offDays.includes(new Date(ds + 'T12:00:00Z').getUTCDay()) || holidays.has(ds));
      const dayIsOff = isOffDay(dStr);
      // Off-days directly before this day: weekly/monthly meetings that fall on them move here (same as the server)
      const precedingOffDays = [];
      for (let dt = new Date(dStr + 'T12:00:00Z'), i = 0; i < 31; i++) {
        dt.setUTCDate(dt.getUTCDate() - 1);
        const ds = dt.toISOString().substring(0, 10);
        if (!isOffDay(ds)) break;
        precedingOffDays.push(ds);
      }

      if (!dayIsOff) {
        (state.meetingRecurringRules || []).forEach(rule => {
          if (!rule || !rule.is_active) return;
          const titleKey = String(rule.title || '').trim().toLowerCase();
          if (existingTitles.has(titleKey) || existingRuleIds.has(rule.id)) return;
          const excluded = Array.isArray(rule.excluded_dates) ? rule.excluded_dates : [];
          if (excluded.includes(dStr)) return;

          const anchorStr = String(rule.starts_from || rule.last_generated_date || todayStr).substring(0, 10);
          const freq = rule.frequency || 'weekly';
          const fallsOn = (candStr) => {
            if (candStr < anchorStr) return false;
            const anchorDt = new Date(anchorStr + 'T12:00:00Z');
            const candDt = new Date(candStr + 'T12:00:00Z');
            const diffDays = Math.round((candDt - anchorDt) / 86400000);

            let matches = false;
            if (freq === 'daily') matches = diffDays >= 0;
            else if (freq === 'weekly') matches = diffDays >= 0 && diffDays % 7 === 0;
            else if (freq === 'biweekly') matches = diffDays >= 0 && diffDays % 14 === 0;
            else if (freq === 'monthly') matches = candDt.getUTCDate() === anchorDt.getUTCDate();
            else if (freq === 'yearly') matches = candDt.getUTCDate() === anchorDt.getUTCDate() && candDt.getUTCMonth() === anchorDt.getUTCMonth();
            else if (freq === 'weekdays') {
              const wds = Array.isArray(rule.weekdays) ? rule.weekdays.map(Number) : [];
              matches = diffDays >= 0 && wds.includes(candDt.getUTCDay());
            }
            else if (freq === 'custom') {
              const n = Math.max(1, Number(rule.interval_count) || 1);
              const u = String(rule.interval_unit || 'weeks').toLowerCase();
              if (u === 'days') matches = diffDays >= 0 && diffDays % n === 0;
              else if (u === 'months') {
                const monthDiff = (candDt.getUTCFullYear() - anchorDt.getUTCFullYear()) * 12 + (candDt.getUTCMonth() - anchorDt.getUTCMonth());
                matches = monthDiff >= 0 && monthDiff % n === 0 && candDt.getUTCDate() === anchorDt.getUTCDate();
              } else {
                matches = diffDays >= 0 && diffDays % (n * 7) === 0;
              }
            }
            return matches;
          };
          const movesOffDays = freq !== 'daily' && freq !== 'weekdays';
          const matches = fallsOn(dStr) || (movesOffDays && precedingOffDays.some(fallsOn));

          if (matches) {
            const stT = String(rule.start_time || '10:00').substring(0, 5);
            const enT = String(rule.end_time || '11:00').substring(0, 5);
            projectedDayMeetings.push({
              id: `proj_${rule.id}_${dStr}`,
              is_projected: true,
              recurring_rule_id: rule.id,
              is_recurring: true,
              recurring_frequency: rule.frequency_label || freq,
              title: rule.title,
              start_date_time: `${dStr} ${stT}:00`,
              end_date_time: `${dStr} ${enT}:00`,
              users: (rule.user_ids || []).map(uid => ({ id: uid })),
              guests: rule.guests || [],
              meeting_status: 'scheduled'
            });
          }
        });
      }
    }

    const extDayEvents = externalWeekEvents.filter(ev => ev.date === dStr);
    const dayMeetings = [...realDayMeetings, ...projectedDayMeetings, ...extDayEvents]
      .sort((a, b) => String(a.start_date_time).localeCompare(String(b.start_date_time)));

    const cards = dayMeetings.map(m => {
      const timeText = formatTimeRange(m.start_date_time, m.end_date_time);

      if (m.is_external_gcal) {
        const joinLink = m.meet_link || (/^https?:\/\//i.test(m.location || '') ? m.location : '');
        return `
          <div class="p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/50 space-y-1.5">
            ${calendarStatusHtml('google')}
            <div class="text-[13px] font-bold leading-snug text-slate-900 dark:text-white">${escapeHtml(m.title)}</div>
            <div class="text-xs text-slate-600 dark:text-slate-300">${m.is_all_day ? 'All day' : timeText}</div>
            ${m.location && !joinLink ? `<div class="text-[11px] text-slate-500 dark:text-slate-400 truncate">📍 ${escapeHtml(m.location)}</div>` : ''}
            <div class="flex flex-wrap gap-1.5 pt-1">
              ${joinLink ? `<a href="${escapeHtml(joinLink)}" target="_blank" rel="noopener" class="px-2.5 py-1.5 rounded-md bg-purple-600 hover:bg-purple-700 text-white text-[11px] font-semibold">Join</a>` : ''}
              ${m.html_link ? `<a href="${escapeHtml(m.html_link)}" target="_blank" rel="noopener" class="px-2.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 text-[11px] font-semibold">Open in Google</a>` : ''}
            </div>
          </div>
        `;
      }

      const status = getCalendarMeetingStatus(m);
      const isCancelled = status === 'cancelled';
      const att = m.attendance_summary || {};
      const teamCount = (m.users || []).length;
      const guestCount = (m.guests || []).length;
      const people = att.marked
        ? `${(att.present || 0) + (att.late || 0)} of ${att.total || 0} attended`
        : `${teamCount} ${teamCount === 1 ? 'person' : 'people'}`;
      const guestsText = guestCount
        ? (att.guests_marked ? ` + ${att.guests_present || 0} of ${guestCount} guests` : ` + ${guestCount} guest${guestCount === 1 ? '' : 's'}`)
        : '';
      const ref = m.is_projected ? `null, '${escapeHtml(m.recurring_rule_id)}', '${dStr}'` : `${Number(m.id)}`;
      const [mainAction, mainLabel] = isCancelled ? [] : status === 'done'
        ? ['open', 'View MoM']
        : (status === 'needs_mom' || status === 'now' ? ['open', 'Add MoM'] : ['edit', 'Edit']);

      return `
        <div class="p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/50 space-y-1.5">
          ${calendarStatusHtml(status)}
          <button type="button" onclick="runMeetingAction(this, '${m.is_projected ? 'edit' : 'open'}', ${ref})"
            class="block w-full text-left text-[13px] font-bold leading-snug hover:underline ${isCancelled ? 'line-through text-slate-500 dark:text-slate-400' : 'text-slate-900 dark:text-white'}">${escapeHtml(m.title)}</button>
          <div class="text-xs font-medium text-slate-700 dark:text-slate-200">${timeText}</div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400">${people}${guestsText}</div>
          ${m.is_recurring && m.recurring_frequency ? `<div class="text-[11px] text-slate-500 dark:text-slate-400">Repeats: ${escapeHtml(String(m.recurring_frequency).replace(/^./, c => c.toUpperCase()))}</div>` : ''}
          ${isCancelled && m.cancelled_reason ? `<div class="text-[11px] text-slate-500 dark:text-slate-400">Reason: ${escapeHtml(m.cancelled_reason)}</div>` : ''}
          ${m.is_projected ? '' : formatMeetingModeBadge(m.meeting_mode, m.meeting_mode_detail)}
          <div class="flex gap-1.5 pt-1">
            ${mainAction ? `<button type="button" onclick="runMeetingAction(this, '${mainAction}', ${ref})" class="flex-1 px-2 py-1.5 rounded-md text-[11px] font-semibold ${status === 'needs_mom' || status === 'now'
              ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
              : 'border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700'}">${mainLabel}</button>` : ''}
            <button type="button" onclick="openMeetingMenu(event, this, '${status}', ${ref})" aria-haspopup="menu" class="${mainAction ? '' : 'flex-1'} px-2 py-1.5 rounded-md border border-slate-300 dark:border-slate-600 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700">More</button>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="rounded-xl border ${isToday ? 'border-emerald-400 ring-2 ring-emerald-200 dark:ring-emerald-900' : 'border-slate-200 dark:border-slate-700'} bg-white dark:bg-slate-800 shadow-sm flex flex-col min-h-[140px]">
        <div class="px-3 py-2 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between ${isToday ? 'bg-emerald-50 dark:bg-emerald-950/30' : (isPast ? 'bg-slate-50 dark:bg-slate-900/40' : '')}">
          <div>
            <div class="text-[10px] font-bold uppercase tracking-wider ${isToday ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-500'}">${d.toLocaleDateString('en-GB', { weekday: 'long' })}</div>
            <div class="text-sm font-bold text-slate-900 dark:text-white">${fmt(d)}${isToday ? ' <span class="ml-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">Today</span>' : ''}</div>
          </div>
          <span class="text-[11px] text-slate-500 dark:text-slate-400" title="Meetings on this day">${dayMeetings.length || ''}</span>
        </div>
        <div class="p-2 space-y-2 flex-1">
          ${cards || `<button onclick="openMeetingModalForDate('${dStr}')" class="w-full h-full min-h-[60px] rounded-lg border border-dashed border-slate-200 dark:border-slate-700 text-[11px] text-slate-400 hover:text-emerald-600 hover:border-emerald-400">No meetings<br><span class="font-semibold">+ Add meeting</span></button>`}
          ${renderDayBreaksSummary(breakDays[dStr])}
        </div>
      </div>
    `;
  }).join('');
}

window.openMeetingModalForDate = function(dateStr) {
  openMeetingModal();
  document.getElementById('mt-date').value = dateStr;
  updateMeetingNextSlotPreview();
};

// ============================================================================
// POSTPONE / RESCHEDULE MEETING
// ============================================================================
// Later dates of a repeating meeting are only previews: save that date as a real meeting first, then open the chosen action
window.openAutoMeeting = async function(btn, ruleId, dateStr, action) {
  const buttons = btn.parentElement.querySelectorAll('button');
  buttons.forEach(b => { b.disabled = true; });
  try {
    const { id } = await apiFetch(`/api/meetings/recurring/${encodeURIComponent(ruleId)}/occurrence`, {
      method: 'POST',
      body: JSON.stringify({ date: dateStr })
    });
    await loadAllData();
    if (!(state.meetings || []).some(m => Number(m.id) === Number(id))) {
      throw new Error('Could not open this meeting. Please refresh and try again.');
    }
    if (action === 'edit') openMeetingModal('team', id);
    else if (action === 'postpone') openPostponeMeetingModal(id);
    else if (action === 'cancel') openCancelMeetingModal(id);
    else await deleteMeeting(id);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    buttons.forEach(b => { b.disabled = false; });
  }
};

window.openPostponeMeetingModal = function(meetingId) {
  const m = state.meetings.find(x => Number(x.id) === Number(meetingId));
  if (!m) return;
  document.getElementById('meeting-postpone-modal').classList.remove('hidden');
  document.getElementById('postpone-meeting-id').value = m.id;
  const d = String(m.start_date_time).substring(0, 10);
  const st = String(m.start_date_time).substring(11, 16);
  const en = String(m.end_date_time).substring(11, 16);
  document.getElementById('postpone-meeting-subtitle').textContent =
    `${m.title} • currently ${d} (${formatTime12h(st)} – ${formatTime12h(en)})`;
  document.getElementById('postpone-new-date').value = d;
  document.getElementById('postpone-new-start').value = st;
  document.getElementById('postpone-new-end').value = en;
  document.getElementById('postpone-reason').value = '';
  document.getElementById('postpone-send-email').checked = true;
  document.getElementById('postpone-new-date').dataset.origDate = d;
  document.getElementById('postpone-new-start').dataset.orig = st;
  document.getElementById('postpone-new-end').dataset.orig = en;
};

window.openPostponeModalFromMom = function() {
  const id = Number(document.getElementById('mom-meeting-id').value);
  closeMeetingMomModal();
  openPostponeMeetingModal(id);
};

window.openCancelMeetingModal = function(meetingId) {
  const m = (state.meetings || []).find(x => Number(x.id) === Number(meetingId));
  if (!m) return;
  document.getElementById('cancel-meeting-id').value = m.id;
  document.getElementById('cancel-meeting-title').textContent = m.title || 'Meeting';
  const dStr = String(m.start_date_time || '').substring(0, 10);
  const st = formatTime12h(String(m.start_date_time || '').substring(11, 16));
  const en = formatTime12h(String(m.end_date_time || '').substring(11, 16));
  document.getElementById('cancel-meeting-slot').textContent = `${dStr} • ${st} – ${en}`;
  document.getElementById('cancel-meeting-reason').value = '';
  document.getElementById('cancel-meeting-send-email').checked = true;
  document.getElementById('meeting-cancel-modal')?.classList.remove('hidden');
};

window.closeCancelMeetingModal = function() {
  document.getElementById('meeting-cancel-modal')?.classList.add('hidden');
};

window.openEditMeetingFromMom = function() {
  const id = Number(document.getElementById('mom-meeting-id').value);
  closeMeetingMomModal();
  openMeetingModal('team', id);
};

window.toggleMomManualNotifyPanel = function() {
  const panel = document.getElementById('mom-manual-notify-panel');
  const listEl = document.getElementById('mom-notify-users-list');
  if (!panel || !listEl) return;

  const isOpening = panel.classList.contains('hidden');
  if (!isOpening) {
    panel.classList.add('hidden');
    return;
  }

  const id = Number(document.getElementById('mom-meeting-id').value);
  const m = state.meetings.find(x => Number(x.id) === id);
  const attendees = (m && Array.isArray(m.users) && m.users.length)
    ? m.users
    : state.meta.users;

  listEl.innerHTML = attendees.map(u => `
    <label class="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-blue-200 dark:border-blue-800 cursor-pointer text-[11px] font-semibold">
      <input type="checkbox" name="mom_notify_uid" value="${u.id}" checked class="rounded text-blue-600" />
      <span>${escapeHtml(u.first_name)} ${escapeHtml(u.last_name || '')}</span>
    </label>
  `).join('');

  const noteInput = document.getElementById('mom-notify-custom-note');
  if (noteInput) noteInput.value = '';
  panel.classList.remove('hidden');
};

window.toggleAllMomNotifyUsers = function(checked) {
  document.querySelectorAll('input[name="mom_notify_uid"]').forEach(cb => {
    cb.checked = Boolean(checked);
  });
};

window.sendManualMeetingNotification = async function() {
  const id = Number(document.getElementById('mom-meeting-id').value);
  const user_ids = Array.from(document.querySelectorAll('input[name="mom_notify_uid"]:checked')).map(cb => Number(cb.value));
  if (user_ids.length === 0) {
    showToast('Please select at least one participant to notify.', 'error');
    return;
  }
  const custom_note = (document.getElementById('mom-notify-custom-note')?.value || '').trim();
  const btn = document.getElementById('mom-notify-send-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }
  try {
    const res = await apiFetch(`/api/meetings/${id}/notify`, {
      method: 'POST',
      body: JSON.stringify({ user_ids, custom_note })
    });
    showToast(res.message || 'Participants notified!');
    document.getElementById('mom-manual-notify-panel')?.classList.add('hidden');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '📨 Send Notification Now'; }
  }
};

window.applyPostponeOffset = function(addDays, addHours) {
  const dEl = document.getElementById('postpone-new-date');
  const sEl = document.getElementById('postpone-new-start');
  const eEl = document.getElementById('postpone-new-end');
  const origDate = dEl.dataset.origDate || dEl.value;
  const shift = (timeStr) => {
    const [h, mi] = String(timeStr || '10:00').split(':').map(Number);
    const nh = Math.min(23, h + addHours);
    return `${String(nh).padStart(2, '0')}:${String(mi || 0).padStart(2, '0')}`;
  };
  const base = new Date(origDate + 'T00:00:00');
  base.setDate(base.getDate() + addDays);
  dEl.value = localDateStr(base);
  sEl.value = shift(sEl.dataset.orig || sEl.value);
  eEl.value = shift(eEl.dataset.orig || eEl.value);
};

window.closePostponeMeetingModal = function() {
  document.getElementById('meeting-postpone-modal').classList.add('hidden');
};

// ============================================================================
// GUESTS (Schedule modal draft list + MoM guest roll-call)
// ============================================================================
function renderMeetingClientCheckboxes() {
  const box = document.getElementById('mt-clients-checkboxes');
  if (!box) return;
  const clients = state.meta.clients || [];
  box.innerHTML = clients.length
    ? clients.map(c => `
        <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 cursor-pointer text-[11px]">
          <input type="checkbox" name="mt_client_ids" value="${c.id}" class="rounded text-emerald-600" />
          <span class="font-semibold">${c.first_name} ${c.last_name || ''}</span>
          ${c.company ? `<span class="text-slate-400">(${c.company})</span>` : ''}
        </label>
      `).join('')
    : '';
}

function renderDraftGuestPills() {
  const box = document.getElementById('mt-draft-guests-pills');
  if (!box) return;
  box.innerHTML = draftMeetingGuests.map((g, i) => `
    <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 text-[11px] font-semibold">
      🎟️ ${g.name}${g.email ? ` <span class="font-normal opacity-75">&lt;${g.email}&gt;</span>` : ''}
      <button type="button" onclick="removeDraftMeetingGuest(${i})" class="ml-0.5 hover:text-red-600">✕</button>
    </span>
  `).join('');
}

window.addDraftMeetingGuest = function() {
  const nEl = document.getElementById('mt-guest-name-input');
  const eEl = document.getElementById('mt-guest-email-input');
  const name = nEl.value.trim();
  const email = eEl.value.trim();
  if (!name && !email) return showToast('Enter guest name or email', 'error');
  draftMeetingGuests.push({ id: `guest_${Date.now()}_${draftMeetingGuests.length}`, name: name || email, email, type: 'external' });
  nEl.value = ''; eEl.value = '';
  renderDraftGuestPills();
};

window.removeDraftMeetingGuest = function(i) {
  draftMeetingGuests.splice(i, 1);
  renderDraftGuestPills();
};

window.checkTaskHolidayConflict = function() {
  const warnEl = document.getElementById('task-holiday-warning');
  if (!warnEl) return;
  const sVal = document.getElementById('task-start-date')?.value;
  const dVal = document.getElementById('task-due-date')?.value;
  const msgs = [];
  if (sVal) {
    const sOff = getClientOffDayInfo(sVal);
    if (sOff.isOff) msgs.push(`Start Date (${sVal}) falls on ${sOff.label}`);
  }
  if (dVal && dVal !== sVal) {
    const dOff = getClientOffDayInfo(dVal);
    if (dOff.isOff) msgs.push(`Due Date (${dVal}) falls on ${dOff.label}`);
  }
  if (msgs.length) {
    warnEl.textContent = `🏖 Heads up: ${msgs.join(' • ')}. Auto-recurring tasks & reminders skip off-days automatically.`;
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }
};

window.updateMeetingNextSlotPreview = function() {
  if (typeof syncMeetingDateTimeMinAndPresets === 'function') syncMeetingDateTimeMinAndPresets();
  const box = document.getElementById('mt-next-slot-preview-box');
  const txt = document.getElementById('mt-next-slot-preview-text');
  const warnEl = document.getElementById('meeting-holiday-warning');
  const freq = document.getElementById('mt-recurring-freq').value;
  const dateVal = document.getElementById('mt-date').value;

  if (warnEl) {
    const off = dateVal ? getClientOffDayInfo(dateVal) : { isOff: false };
    if (off.isOff) {
      warnEl.textContent = `🏖 Calendar Conflict: ${dateVal} is marked as ${off.label}. You can pick a working day to avoid disturbing the team.`;
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }
  }

  // If user changed date/time while editing a meeting, auto-select "All attendees" so reschedules aren't silently missed
  const editIdElCur = document.getElementById('mt-edit-id');
  if (editIdElCur && editIdElCur.value && state.editingMeetingOrig && Number(state.editingMeetingOrig.id) === Number(editIdElCur.value)) {
    const curD = document.getElementById('mt-date')?.value || '';
    const curS = document.getElementById('mt-start-time')?.value || '';
    const curE = document.getElementById('mt-end-time')?.value || '';
    const origD = state.editingMeetingOrig.date || '';
    if ((origD && curD !== origD) || curS !== state.editingMeetingOrig.start_time || curE !== state.editingMeetingOrig.end_time) {
      const allRadio = document.querySelector('input[name="mt_edit_notify_mode"][value="all"]');
      const silentRadio = document.querySelector('input[name="mt_edit_notify_mode"][value="none"]');
      if (allRadio && silentRadio && silentRadio.checked) {
        allRadio.checked = true;
      }
    }
  }

  // Refresh live Free/Busy badges & Double-Booking conflict check for the chosen Date & Time Slot
  if (typeof refreshMeetingModalAvailability === 'function') {
    refreshMeetingModalAvailability();
  }

  if (!box || !txt) return;
  if (freq === 'none' || !dateVal) { box.classList.add('hidden'); return; }
  const st = document.getElementById('mt-start-time').value;
  const en = document.getElementById('mt-end-time').value;
  const skipOffDays = state.meta?.holidayCalendar?.pause_recurring_meetings !== false;
  let curStr = dateVal;
  const slots = [];
  const skipped = [];

  const customN = Math.max(1, Math.min(365, Number(document.getElementById('mt-custom-interval')?.value) || 1));
  const customU = document.getElementById('mt-custom-unit')?.value || 'weeks';
  const selectedWeekdays = Array.from(document.querySelectorAll('input[name="mt_weekdays"]:checked')).map(cb => Number(cb.value));

  for (let i = 0; i < 3; i++) {
    const dt = new Date(curStr + 'T12:00:00Z');
    if (freq === 'weekdays') {
      if (selectedWeekdays.length > 0) {
        for (let step = 0; step < 8; step++) {
          dt.setUTCDate(dt.getUTCDate() + 1);
          if (selectedWeekdays.includes(dt.getUTCDay())) break;
        }
      } else {
        dt.setUTCDate(dt.getUTCDate() + 7);
      }
    } else if (freq === 'custom') {
      if (customU === 'days') dt.setUTCDate(dt.getUTCDate() + customN);
      else if (customU === 'months') dt.setUTCMonth(dt.getUTCMonth() + customN);
      else dt.setUTCDate(dt.getUTCDate() + customN * 7);
    } else if (freq === 'daily') dt.setUTCDate(dt.getUTCDate() + 1);
    else if (freq === 'weekly') dt.setUTCDate(dt.getUTCDate() + 7);
    else if (freq === 'biweekly') dt.setUTCDate(dt.getUTCDate() + 14);
    else if (freq === 'monthly') dt.setUTCMonth(dt.getUTCMonth() + 1);
    else dt.setUTCDate(dt.getUTCDate() + 7);

    let guard = 0;
    while (skipOffDays && guard < 31) {
      const checkStr = dt.toISOString().substring(0, 10);
      const off = getClientOffDayInfo(checkStr);
      if (!off.isOff) break;
      const shortLbl = dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
      if (!skipped.includes(shortLbl)) skipped.push(shortLbl);
      if (freq === 'weekdays' && selectedWeekdays.length > 0) {
        for (let step = 0; step < 8; step++) {
          dt.setUTCDate(dt.getUTCDate() + 1);
          if (selectedWeekdays.includes(dt.getUTCDay())) break;
        }
      } else {
        dt.setUTCDate(dt.getUTCDate() + 1);
      }
      guard++;
    }
    curStr = dt.toISOString().substring(0, 10);
    slots.push(dt.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' }));
  }
  const skippedNote = skipped.length ? ` • 🏖 Skipped: ${skipped.join(', ')}` : '';
  txt.textContent = `${slots.join(' • ')} (${formatTime12h(st)} – ${formatTime12h(en)})${skippedNote}`;
  box.classList.remove('hidden');
};

function renderMomGuestRollCall() {
  const container = document.getElementById('mom-guest-attendance-list');
  if (!container) return;
  if (!currentMomGuests.length) {
    container.innerHTML = `<p class="md:col-span-2 text-[11px] text-slate-400 py-2 text-center">No guests invited to this meeting. Add a walk-in guest above if needed.</p>`;
    return;
  }
  const statuses = [
    { key: 'present', label: '✓ Present', activeCls: 'bg-emerald-600 text-white border-emerald-600' },
    { key: 'late', label: '🕒 Late', activeCls: 'bg-amber-500 text-white border-amber-500' },
    { key: 'absent', label: '✕ Absent', activeCls: 'bg-red-600 text-white border-red-600' }
  ];
  container.innerHTML = currentMomGuests.map(g => {
    const cur = currentMomGuestAttendanceMap[g.id]?.status || 'pending';
    const btns = statuses.map(st => `
      <button type="button" onclick="setGuestMeetingAttendance('${g.id}', '${st.key}')"
        class="px-2 py-1.5 rounded-md text-[11px] font-bold border transition ${cur === st.key ? st.activeCls : 'bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'}">
        ${st.label}
      </button>`).join('');
    return `
      <div class="p-2.5 rounded-xl bg-white dark:bg-slate-800 border border-emerald-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-7 h-7 shrink-0 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 flex items-center justify-center text-xs">🎟️</span>
          <div class="min-w-0">
            <div class="font-bold text-slate-900 dark:text-white leading-tight truncate">${g.name}</div>
            <div class="text-[10px] text-slate-400 truncate">${g.email || (g.type === 'client' ? 'Client' : 'External Guest')}</div>
          </div>
        </div>
        <div class="flex items-center gap-1">${btns}</div>
      </div>`;
  }).join('');
}

window.setGuestMeetingAttendance = function(guestId, statusKey) {
  currentMomGuestAttendanceMap[guestId] = { status: statusKey, note: '' };
  renderMomGuestRollCall();
};

window.addGuestInsideMomModal = function() {
  const nEl = document.getElementById('mom-new-guest-name');
  const eEl = document.getElementById('mom-new-guest-email');
  const name = nEl.value.trim();
  const email = eEl.value.trim();
  if (!name && !email) return showToast('Enter guest name', 'error');
  const g = { id: `guest_${Date.now()}`, name: name || email, email, type: 'external' };
  currentMomGuests.push(g);
  currentMomGuestAttendanceMap[g.id] = { status: 'present', note: '' };
  nEl.value = ''; eEl.value = '';
  renderMomGuestRollCall();
};

function renderMeetingsTable() {
  // 1. Render Active Recurring Meeting Schedules Banner
  const rulesBox = document.getElementById('meetings-recurring-rules-box');
  const rulesList = document.getElementById('meetings-recurring-rules-list');
  const activeRules = (state.meetingRecurringRules || []).filter(r => r.is_active);
  if (rulesBox && rulesList) {
    const countPill = document.getElementById('meetings-recurring-count-pill');
    if (countPill) countPill.textContent = `${activeRules.length} ${activeRules.length === 1 ? 'rule' : 'rules'}`;
    if (activeRules.length === 0 || state.meetingsTabMode === 'report') {
      rulesBox.classList.add('hidden');
    } else {
      rulesBox.classList.remove('hidden');
      rulesList.innerHTML = activeRules.map(r => {
        const memberNames = (r.user_ids || []).map(uid => {
          const u = state.meta.users.find(x => Number(x.id) === Number(uid));
          return u ? u.first_name : '';
        }).filter(Boolean).join(', ');
        const scopeLabel = r.scope === 'individual' ? '👤 1-on-1' : '👥 Team';
        return `
          <div class="p-3 rounded-lg bg-white dark:bg-slate-900 border border-emerald-200 dark:border-slate-700 flex items-center justify-between gap-2">
            <div>
              <div class="flex items-center gap-1.5">
                <span class="px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 font-bold text-[10px]">
                  🔁 ${String(r.frequency).toUpperCase()} • ${scopeLabel}
                </span>
                <span class="text-[11px] font-mono text-slate-500">${formatTime12h(r.start_time)} – ${formatTime12h(r.end_time)}</span>
              </div>
              <div class="font-bold text-slate-900 dark:text-white mt-1">${r.title}</div>
              <div class="text-[11px] text-slate-500">Attendees: ${memberNames || 'Team'}${(r.guests || []).length ? ` • 🎟️ ${(r.guests || []).length} guest(s)` : ''}</div>
              ${r.next_slot_date ? `
                <div class="mt-1.5 inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600">
                  <span class="text-[10px] font-bold text-slate-500 uppercase">Next Slot</span>
                  <span class="text-[11px] font-bold text-slate-800 dark:text-slate-100">${new Date(r.next_slot_date + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' })} • ${formatTime12h(r.start_time)} – ${formatTime12h(r.end_time)}</span>
                </div>` : ''}
            </div>
            ${state.user?.isStrictAdmin ? `<button onclick="stopRecurringMeetingRule('${r.id}')" class="px-2.5 py-1 rounded bg-red-50 text-red-600 hover:bg-red-100 border border-red-200 text-[11px] font-semibold shrink-0">Stop Rule</button>` : ''}
          </div>
        `;
      }).join('');
    }
  }

  // 2. Render Weekly Calendar + Meetings Table
  renderWeeklyMeetingsCalendar();
  const tbody = document.getElementById('meetings-table-tbody');
  if (!state.meetings || state.meetings.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-slate-400">No meetings scheduled yet. Click "+ Schedule Meeting / 1-on-1" to add one.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.meetings.map(m => {
    const datePart = String(m.start_date_time).substring(0, 10);
    const startPart = formatTime12h(String(m.start_date_time).substring(11, 16));
    const endPart = formatTime12h(String(m.end_date_time).substring(11, 16));
    const isToday = Number(m.is_today) === 1;
    const isIndividual = m.scope === 'individual' || (m.users || []).length <= 2;

    const participantBadges = (m.users || []).map(u => {
      const attStatus = m.attendance?.[u.id]?.status || 'pending';
      let dotColor = 'bg-slate-300';
      if (attStatus === 'present') dotColor = 'bg-emerald-500';
      else if (attStatus === 'late') dotColor = 'bg-amber-500';
      else if (attStatus === 'absent') dotColor = 'bg-red-500';
      else if (attStatus === 'excused') dotColor = 'bg-blue-500';

      return `
        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium">
          <span class="w-1.5 h-1.5 rounded-full ${dotColor}"></span>
          <span>${u.first_name}</span>
        </span>
      `;
    }).join(' ');

    const attSum = m.attendance_summary || { total: (m.users || []).length, present: 0, late: 0, marked: 0 };
    const attendedCount = (attSum.present || 0) + (attSum.late || 0);
    const hasMom = Boolean((m.mom_highlights && m.mom_highlights.trim()) || (m.mom_discussion && m.mom_discussion.trim()) || (m.mom_decisions && m.mom_decisions.trim()));

    return `
      <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
        <td class="py-3.5 px-4">
          <button onclick="openMeetingMomModal(${m.id})" class="font-bold text-slate-900 dark:text-white hover:text-emerald-600 text-sm text-left block">
            ${m.title}
          </button>
          <div class="text-[11px] text-slate-500 flex items-center gap-2 mt-0.5">
            <span>${m.workspace_title || 'Workspace'}</span>
            ${isToday ? `<span class="px-1.5 py-0.2 rounded bg-emerald-600 text-white text-[10px] font-bold">TODAY</span>` : ''}
          </div>
        </td>
        <td class="py-3.5 px-3">
          <div class="flex flex-col gap-1 items-start">
            <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${isIndividual ? 'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/50 dark:text-purple-300' : 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300'}">
              ${isIndividual ? '👤 Individual 1-on-1' : '👥 Team Meeting'}
            </span>
            ${m.is_recurring ? `<span class="text-[10px] font-bold text-emerald-600">🔁 Repeats ${m.recurring_frequency}</span>` : `<span class="text-[10px] text-slate-400">One-Time</span>`}
          </div>
        </td>
        <td class="py-3.5 px-3 font-mono text-xs">
          <div class="font-semibold text-slate-800 dark:text-slate-200">${datePart}</div>
          <span class="inline-block mt-0.5 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[11px]">${startPart} – ${endPart}</span>
        </td>
        <td class="py-3.5 px-3">
          <div class="flex flex-wrap gap-1">${participantBadges || '<span class="text-slate-400">No participants</span>'}</div>
        </td>
        <td class="py-3.5 px-3">
          ${m.meeting_status === 'cancelled'
            ? `<span class="px-2.5 py-1 rounded-lg bg-red-100 text-red-700 border border-red-200 font-bold text-[11px]">🚫 Cancelled</span>`
            : (attSum.marked > 0
                ? `<button onclick="openMeetingMomModal(${m.id})" class="px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 font-bold text-[11px]">
                     ✓ ${attendedCount} / ${attSum.total} Attended
                   </button>`
                : `<button onclick="openMeetingMomModal(${m.id})" class="px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 font-semibold text-[11px] hover:bg-amber-100">
                     ⏳ Mark Attendance (${attSum.total})
                   </button>`)}
        </td>
        <td class="py-3.5 px-3 max-w-xs">
          ${m.meeting_status === 'cancelled'
            ? `<div class="text-[11px] text-red-600 italic">${m.cancelled_reason ? escapeHtml(m.cancelled_reason) : 'Cancelled meeting'}</div>`
            : (hasMom
                ? `<div onclick="openMeetingMomModal(${m.id})" class="cursor-pointer p-2 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:border-blue-400">
                     <div class="text-[10px] font-bold text-emerald-600 uppercase mb-0.5">✓ MoM Recorded</div>
                     <p class="text-[11px] text-slate-700 dark:text-slate-300 truncate">${m.mom_highlights || m.mom_discussion || m.mom_decisions}</p>
                   </div>`
                : `<button onclick="openMeetingMomModal(${m.id})" class="text-blue-600 hover:underline font-semibold text-xs">
                     + Record Minutes (MoM)
                   </button>`)}
        </td>
        <td class="py-3.5 px-4 text-right space-x-1 whitespace-nowrap">
          ${m.meeting_status !== 'cancelled' ? `<button onclick="openMeetingMomModal(${m.id})" class="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold text-xs shadow-xs">📝 Attendance & MoM</button>` : ''}
          ${m.meeting_status !== 'completed' && m.meeting_status !== 'cancelled' ? `<button onclick="openPostponeMeetingModal(${m.id})" class="px-2.5 py-1.5 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 text-xs font-semibold">⏳ Postpone</button>` : ''}
          ${m.meeting_status !== 'completed' && m.meeting_status !== 'cancelled' ? `<button onclick="openCancelMeetingModal(${m.id})" class="px-2.5 py-1.5 rounded-lg bg-red-50 text-red-700 border border-red-200 text-xs font-semibold">🚫 Cancel</button>` : ''}
          <button onclick="deleteMeeting(${m.id})" class="px-2.5 py-1.5 rounded-lg bg-red-50 text-red-600 border border-red-200 text-xs">
            Del
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

window.openMeetingModal = function(preselectedScope = 'team', editMeetingId = null) {
  const m = editMeetingId ? state.meetings.find(x => Number(x.id) === Number(editMeetingId)) : null;
  document.getElementById('meeting-modal').classList.remove('hidden');

  const editIdEl = document.getElementById('mt-edit-id');
  const titleHeading = document.getElementById('mt-modal-title');
  const submitBtn = document.getElementById('mt-modal-submit');
  const editNotifyBox = document.getElementById('mt-edit-notify-box');
  const createNotifyWrap = document.getElementById('mt-create-notify-wrap');
  const seriesWrap = document.getElementById('mt-edit-series-wrap');

  document.getElementById('mt-workspace').innerHTML = state.meta.workspaces.map(w =>
    `<option value="${w.id}">${w.title}</option>`
  ).join('');

  if (m) {
    if (editIdEl) editIdEl.value = m.id;
    if (titleHeading) titleHeading.textContent = `Edit Meeting (#${m.id}) — Add Users or Update Details`;
    if (submitBtn) submitBtn.textContent = 'Save Changes';
    if (editNotifyBox) editNotifyBox.classList.remove('hidden');
    if (createNotifyWrap) createNotifyWrap.classList.add('hidden');
    const hasMatchingRule = Boolean(m.recurring_rule_id) ||
      (state.meetingRecurringRules || []).some(r => r.is_active && String(r.title || '').trim().toLowerCase() === String(m.title || '').trim().toLowerCase());
    if (seriesWrap) seriesWrap.classList.toggle('hidden', !hasMatchingRule);
    state.editingMeetingOrig = {
      id: m.id,
      title: m.title || '',
      date: String(m.start_date_time || '').substring(0, 10) || '',
      start_time: String(m.start_date_time || '').substring(11, 16) || '10:00',
      end_time: String(m.end_date_time || '').substring(11, 16) || '11:00',
      isSeries: hasMatchingRule
    };
    const silentRadio = document.querySelector('input[name="mt_edit_notify_mode"][value="none"]');
    if (silentRadio) silentRadio.checked = true;

    const dateEl = document.getElementById('mt-date');
    const stEl = document.getElementById('mt-start-time');
    if (dateEl) dateEl.removeAttribute('min');
    if (stEl) stEl.removeAttribute('min');
    document.getElementById('mt-title').value = m.title || '';
    document.getElementById('mt-agenda-notes').value = m.agenda_notes || '';
    document.getElementById('mt-date').value = String(m.start_date_time || '').substring(0, 10) || getUaeNow().dateStr;
    document.getElementById('mt-start-time').value = String(m.start_date_time || '').substring(11, 16) || '10:00';
    document.getElementById('mt-end-time').value = String(m.end_date_time || '').substring(11, 16) || '11:00';
    if (m.workspace_id) document.getElementById('mt-workspace').value = m.workspace_id;
    syncMeetingDateTimeMinAndPresets(true);

    document.querySelectorAll('input[name="mt_weekdays"]').forEach(cb => {
      cb.checked = Array.isArray(m.recurring_weekdays) && m.recurring_weekdays.includes(Number(cb.value));
    });
    if (document.getElementById('mt-custom-interval')) {
      document.getElementById('mt-custom-interval').value = m.recurring_interval || 2;
    }
    if (document.getElementById('mt-custom-unit') && m.recurring_unit) {
      document.getElementById('mt-custom-unit').value = m.recurring_unit;
    }
    const editFreqKey = m.is_recurring
      ? (m.recurring_raw_frequency || (Array.isArray(m.recurring_weekdays) && m.recurring_weekdays.length ? 'weekdays' : (['daily', 'weekly', 'monthly', 'custom', 'weekdays'].includes(String(m.recurring_frequency || '').toLowerCase()) ? String(m.recurring_frequency).toLowerCase() : 'weekly')))
      : 'none';
    setMeetingRecurrence(editFreqKey);
    setMeetingScope(m.scope || 'team');
    setMeetingMode(m.meeting_mode || 'on_location', m.meeting_mode_detail || '');
    const existingUserIds = (m.users || []).map(u => Number(u.id));
    renderAvatarChipCheckboxes('mt-users-checkboxes', 'mt_user_ids', existingUserIds);

    draftMeetingGuests = Array.isArray(m.guests) ? JSON.parse(JSON.stringify(m.guests)) : [];
    renderDraftGuestPills();
    renderMeetingClientCheckboxes();
    updateMeetingNextSlotPreview();
  } else {
    if (editIdEl) editIdEl.value = '';
    if (titleHeading) titleHeading.textContent = 'Schedule Meeting / Executive Agenda';
    if (submitBtn) submitBtn.textContent = 'Schedule & Notify';
    if (editNotifyBox) editNotifyBox.classList.add('hidden');
    if (createNotifyWrap) createNotifyWrap.classList.remove('hidden');
    if (seriesWrap) seriesWrap.classList.add('hidden');

    const smartSlot = getNextAvailableUaeSlot();
    document.getElementById('mt-title').value = '';
    document.getElementById('mt-agenda-notes').value = '';
    document.getElementById('mt-date').value = smartSlot.date;
    document.getElementById('mt-start-time').value = smartSlot.startTime;
    document.getElementById('mt-end-time').value = smartSlot.endTime;
    document.getElementById('mt-send-email').checked = true;
    syncMeetingDateTimeMinAndPresets(false);

    if (state.selectedWorkspace !== 'all') {
      document.getElementById('mt-workspace').value = state.selectedWorkspace;
    }

    document.querySelectorAll('input[name="mt_weekdays"]').forEach(cb => { cb.checked = false; });
    setMeetingRecurrence('none');
    setMeetingScope(preselectedScope);
    const md = state.meetingDefaults || {};
    const defMode = md.default_mode || 'on_location';
    setMeetingMode(defMode, null, true);
    if (!state.meetingDefaults) {
      apiFetch('/api/meeting-defaults').then(r => {
        if (r && r.meetingDefaults) {
          state.meetingDefaults = r.meetingDefaults;
          if (!document.getElementById('mt-edit-id')?.value && !(document.getElementById('mt-mode-detail')?.value || '').trim()) {
            setMeetingMode(r.meetingDefaults.default_mode || 'on_location', null, true);
          }
        }
      }).catch(() => {});
    }
    draftMeetingGuests = [];
    renderDraftGuestPills();
    renderMeetingClientCheckboxes();
    updateMeetingNextSlotPreview();
  }
};

function getUaeNow() {
  // Always compute exact GMT+4 (Asia/Dubai) date & time regardless of client browser timezone
  const nowUtcMs = Date.now();
  const uae = new Date(nowUtcMs + 4 * 60 * 60 * 1000);
  const y = uae.getUTCFullYear();
  const m = String(uae.getUTCMonth() + 1).padStart(2, '0');
  const d = String(uae.getUTCDate()).padStart(2, '0');
  const hh = uae.getUTCHours();
  const mm = uae.getUTCMinutes();
  const tomorrow = new Date(uae.getTime() + 86400000);
  const tmStr = `${tomorrow.getUTCFullYear()}-${String(tomorrow.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrow.getUTCDate()).padStart(2, '0')}`;
  return {
    dateStr: `${y}-${m}-${d}`,
    tomorrowStr: tmStr,
    hours: hh,
    minutes: mm,
    totalMins: hh * 60 + mm,
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
  };
}

function getNextAvailableUaeSlot() {
  const uae = getUaeNow();
  // Round up to the next 30-minute boundary (e.g. 17:06 -> 17:30)
  const nextStartMins = Math.ceil((uae.totalMins + 1) / 30) * 30;
  // If past 18:30 (6:30 PM UAE), auto-advance to tomorrow 10:00 AM - 11:00 AM
  if (nextStartMins > 18 * 60 + 30) {
    return { date: uae.tomorrowStr, startTime: '10:00', endTime: '11:00' };
  }
  const endMins = Math.min(nextStartMins + 60, 23 * 60 + 30);
  const fmt = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  return { date: uae.dateStr, startTime: fmt(nextStartMins), endTime: fmt(endMins) };
}

window.syncMeetingDateTimeMinAndPresets = function(isEditMode = null) {
  const editIdVal = document.getElementById('mt-edit-id')?.value;
  const editing = isEditMode !== null ? Boolean(isEditMode) : Boolean(editIdVal);
  const uae = getUaeNow();
  const dateEl = document.getElementById('mt-date');
  const stEl = document.getElementById('mt-start-time');
  const enEl = document.getElementById('mt-end-time');
  if (!dateEl || !stEl) return;

  if (!editing) {
    dateEl.min = uae.dateStr;
    if (dateEl.value && dateEl.value < uae.dateStr) {
      dateEl.value = uae.dateStr;
    }
  } else {
    dateEl.removeAttribute('min');
  }

  const isToday = dateEl.value === uae.dateStr;
  if (!editing && isToday) {
    stEl.min = uae.hhmm;
    // If currently selected start time is already in the past for today, auto-bump to next available GMT+4 slot
    if (stEl.value && stEl.value < uae.hhmm) {
      const smart = getNextAvailableUaeSlot();
      dateEl.value = smart.date;
      stEl.value = smart.startTime;
      if (enEl) enEl.value = smart.endTime;
    }
  } else {
    stEl.removeAttribute('min');
  }

  // Hide any quick time preset chips that have already passed today (GMT+4)
  const finalIsToday = dateEl.value === uae.dateStr;
  document.querySelectorAll('.mt-time-preset-btn').forEach(btn => {
    const pStart = btn.getAttribute('data-preset-start') || '';
    const passed = !editing && finalIsToday && pStart && pStart <= uae.hhmm;
    btn.classList.toggle('hidden', passed);
  });
};

window.setMeetingMode = function(mode, presetDetail = null, forceAutoFill = false) {
  const valid = ['on_location', 'online', 'on_call'];
  const target = valid.includes(mode) ? mode : 'on_location';
  const hiddenEl = document.getElementById('mt-mode');
  if (hiddenEl) hiddenEl.value = target;

  const activeStyles = {
    on_location: 'mt-mode-pill px-2.5 py-1 rounded-md text-[11px] font-bold bg-emerald-600 text-white transition',
    online: 'mt-mode-pill px-2.5 py-1 rounded-md text-[11px] font-bold bg-blue-600 text-white transition',
    on_call: 'mt-mode-pill px-2.5 py-1 rounded-md text-[11px] font-bold bg-purple-600 text-white transition'
  };
  const inactiveCls = 'mt-mode-pill px-2.5 py-1 rounded-md text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition';

  valid.forEach(k => {
    const btn = document.getElementById(`pill-mt-mode-${k}`);
    if (btn) btn.className = k === target ? activeStyles[k] : inactiveCls;
  });

  const labelEl = document.getElementById('mt-mode-detail-label');
  const inputEl = document.getElementById('mt-mode-detail');
  const hintEl = document.getElementById('mt-mode-detail-hint');
  const chipsEl = document.getElementById('mt-mode-quick-chips');
  const md = state.meetingDefaults || {};

  const defaultForMode = target === 'on_location'
    ? (md.default_location || '')
    : (target === 'on_call' ? (md.default_office_phone || '') : (md.default_online_link || ''));

  const knownDefaults = new Set(
    [md.default_location, md.default_office_phone, md.default_online_link, ...(md.extra_locations || []), ...(md.extra_phones || [])]
      .map(s => String(s || '').trim()).filter(Boolean)
  );

  const meta = {
    on_location: {
      label: '📍 Venue / Office Room / Address (Optional)',
      placeholder: 'e.g. Docman Office — Conference Room A, Dubai',
      hint: 'Sends an In-Person Meeting email, WhatsApp & Google Calendar location invite.'
    },
    online: {
      label: '💻 Online Meeting Link (Google Meet / Zoom / MS Teams)',
      placeholder: 'e.g. https://meet.google.com/abc-defg-hij',
      hint: 'Sends an Online Video Meeting template with a prominent clickable "🔗 Join Online Meeting" button.'
    },
    on_call: {
      label: '📞 Phone Number / Call Bridge / Contact',
      placeholder: 'e.g. +971 50 123 4567 or WhatsApp Audio Call',
      hint: 'Sends an On-Call template with a clickable tap-to-call number in Email & WhatsApp.'
    }
  }[target];

  if (labelEl) labelEl.textContent = meta.label;
  if (inputEl) {
    inputEl.placeholder = meta.placeholder;
    if (presetDetail !== null) {
      inputEl.value = presetDetail;
    } else if (forceAutoFill || !inputEl.value.trim() || knownDefaults.has(inputEl.value.trim())) {
      inputEl.value = defaultForMode;
    }
  }
  if (hintEl) hintEl.textContent = meta.hint;

  // Render 1-click saved location / phone / link chips
  if (chipsEl) {
    let options = [];
    if (target === 'on_location') {
      options = [md.default_location, ...(md.extra_locations || [])].filter(Boolean);
    } else if (target === 'on_call') {
      options = [md.default_office_phone, ...(md.extra_phones || [])].filter(Boolean);
    } else if (target === 'online' && md.default_online_link) {
      options = [md.default_online_link];
    }
    const uniqueOpts = [...new Set(options.map(s => String(s).trim()).filter(Boolean))];
    if (uniqueOpts.length > 0) {
      chipsEl.innerHTML = `<span class="text-[10px] font-bold text-slate-400 self-center">Saved:</span>` +
        uniqueOpts.map(val => `
          <button type="button" onclick="pickMeetingModeChip(this.dataset.val)" data-val="${escapeHtml(val)}"
            class="px-2 py-0.5 rounded-md bg-white dark:bg-slate-800 hover:bg-emerald-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-600 text-[10px] font-semibold text-slate-700 dark:text-slate-200 truncate max-w-[220px]">
            ${escapeHtml(val)}
          </button>
        `).join('');
      chipsEl.classList.remove('hidden');
    } else {
      chipsEl.innerHTML = '';
      chipsEl.classList.add('hidden');
    }
  }
};

window.pickMeetingModeChip = function(val) {
  const inputEl = document.getElementById('mt-mode-detail');
  if (inputEl) inputEl.value = val || '';
};

function formatMeetingModeBadge(mode, detail = '') {
  const m = mode || 'on_location';
  const d = String(detail || '').trim();
  if (m === 'online') {
    const isUrl = /^https?:\/\//i.test(d);
    return isUrl
      ? `<a href="${escapeHtml(d)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 text-[10px] font-bold hover:underline">💻 Online • Join ↗</a>`
      : `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 text-[10px] font-bold">💻 Online${d ? ` • ${escapeHtml(d.slice(0, 24))}` : ''}</span>`;
  }
  if (m === 'on_call') {
    return `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 text-[10px] font-bold">📞 On-Call${d ? ` • ${escapeHtml(d.slice(0, 24))}` : ''}</span>`;
  }
  return d
    ? `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[10px] font-semibold">📍 ${escapeHtml(d.slice(0, 28))}</span>`
    : '';
}

window.setMeetingScope = function(scope) {
  document.getElementById('mt-scope').value = scope;
  const teamBtn = document.getElementById('pill-mt-scope-team');
  const indBtn = document.getElementById('pill-mt-scope-individual');
  const label = document.getElementById('mt-attendees-label');

  if (scope === 'individual') {
    indBtn.className = 'px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1 bg-purple-600 text-white border-purple-600 shadow-xs transition whitespace-nowrap';
    teamBtn.className = 'px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1 bg-transparent text-slate-600 dark:text-slate-300 border-transparent hover:bg-white dark:hover:bg-slate-800 transition whitespace-nowrap';
    if (label) label.textContent = '1-on-1 Attendee';
    const firstOtherUser = state.meta.users.find(u => Number(u.id) !== Number(state.user?.id)) || state.meta.users[0];
    renderAvatarChipCheckboxes('mt-users-checkboxes', 'mt_user_ids', firstOtherUser ? [Number(firstOtherUser.id)] : []);
  } else {
    teamBtn.className = 'px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1 bg-emerald-600 text-white border-emerald-600 shadow-xs transition whitespace-nowrap';
    indBtn.className = 'px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1 bg-transparent text-slate-600 dark:text-slate-300 border-transparent hover:bg-white dark:hover:bg-slate-800 transition whitespace-nowrap';
    if (label) label.textContent = 'Attendees';
    renderAvatarChipCheckboxes('mt-users-checkboxes', 'mt_user_ids', state.meta.users.map(u => Number(u.id)));
  }
};

window.setMeetingRecurrence = function(freq) {
  document.getElementById('mt-recurring-freq').value = freq;
  document.querySelectorAll('.mt-rec-pill').forEach(btn => {
    const active = btn.dataset.freq === freq;
    btn.className = `mt-rec-pill px-1.5 py-1.5 rounded-lg border text-[11px] whitespace-nowrap text-center transition ${
      active
        ? 'font-bold bg-slate-900 dark:bg-emerald-600 text-white border-slate-900 dark:border-emerald-600 shadow-xs'
        : 'font-semibold bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-emerald-400'
    }`;
  });
  const customWrap = document.getElementById('mt-custom-interval-wrap');
  if (customWrap) customWrap.classList.toggle('hidden', freq !== 'custom');
  const wdWrap = document.getElementById('mt-weekdays-wrap');
  if (wdWrap) {
    wdWrap.classList.toggle('hidden', freq !== 'weekdays');
    // If switching to Specific Days and none checked yet, auto-check the current selected date's weekday
    if (freq === 'weekdays') {
      const anyChecked = document.querySelectorAll('input[name="mt_weekdays"]:checked').length > 0;
      if (!anyChecked) {
        const dVal = document.getElementById('mt-date')?.value;
        const dow = dVal ? new Date(dVal + 'T12:00:00Z').getUTCDay() : 5;
        const cb = document.querySelector(`input[name="mt_weekdays"][value="${dow}"]`);
        if (cb) cb.checked = true;
      }
      onMeetingWeekdayToggle(false);
    }
  }
  if (typeof updateMeetingNextSlotPreview === 'function') updateMeetingNextSlotPreview();
};

window.onMeetingWeekdayToggle = function(syncDate = true) {
  const checkedVals = [];
  document.querySelectorAll('input[name="mt_weekdays"]').forEach(cb => {
    const span = cb.nextElementSibling;
    if (cb.checked) {
      checkedVals.push(Number(cb.value));
      if (span) span.className = 'inline-block px-2.5 py-1 rounded-md border border-blue-600 bg-blue-600 text-white font-bold text-[11px] shadow-xs transition';
    } else {
      if (span) span.className = 'inline-block px-2.5 py-1 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-bold text-[11px] transition';
    }
  });
  // Auto-align the first meeting date to the nearest upcoming selected weekday so "Only on Friday" starts on Friday!
  if (syncDate && checkedVals.length > 0 && !document.getElementById('mt-edit-id')?.value) {
    const dateEl = document.getElementById('mt-date');
    if (dateEl && dateEl.value) {
      const cur = new Date(dateEl.value + 'T12:00:00Z');
      if (!checkedVals.includes(cur.getUTCDay())) {
        for (let i = 1; i <= 7; i++) {
          cur.setUTCDate(cur.getUTCDate() + 1);
          if (checkedVals.includes(cur.getUTCDay())) {
            dateEl.value = cur.toISOString().substring(0, 10);
            break;
          }
        }
      }
    }
  }
  if (typeof updateMeetingNextSlotPreview === 'function') updateMeetingNextSlotPreview();
};

window.selectAllMeetingUsers = function(selectAll = true) {
  renderAvatarChipCheckboxes('mt-users-checkboxes', 'mt_user_ids', selectAll ? state.meta.users.map(u => Number(u.id)) : []);
};

window.setMeetingTimePreset = function(startTime, endTime) {
  document.getElementById('mt-start-time').value = startTime;
  document.getElementById('mt-end-time').value = endTime;
  updateMeetingNextSlotPreview();
};

window.closeMeetingModal = function() {
  document.getElementById('meeting-modal').classList.add('hidden');
};

window.stopRecurringMeetingRule = async function(ruleId) {
  if (!confirm('Stop this auto-recurring meeting schedule? Existing scheduled meetings will remain.')) return;
  try {
    await apiFetch(`/api/meetings/recurring/${ruleId}`, { method: 'DELETE' });
    showToast('Recurring meeting rule stopped');
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ============================================================================
// MEETING ATTENDANCE ROLL-CALL & MINUTES OF MEETING (MoM) MODAL
// ============================================================================
window.openMeetingMomModal = function(meetingId) {
  const m = state.meetings.find(x => Number(x.id) === Number(meetingId));
  if (!m) {
    showToast('Loading meeting details...');
    switchTab('meetings');
    return;
  }

  document.getElementById('meeting-mom-modal').classList.remove('hidden');
  document.getElementById('mom-meeting-id').value = m.id;
  document.getElementById('mom-modal-title').textContent = `${m.title} (#${m.id})`;

  const datePart = String(m.start_date_time).substring(0, 10);
  const startPart = formatTime12h(String(m.start_date_time).substring(11, 16));
  const endPart = formatTime12h(String(m.end_date_time).substring(11, 16));
  document.getElementById('mom-modal-date-badge').textContent = `${datePart} • ${startPart} – ${endPart}`;

  const isInd = m.scope === 'individual' || (m.users || []).length <= 2;
  const scopeBadge = document.getElementById('mom-modal-scope-badge');
  scopeBadge.textContent = isInd ? '👤 INDIVIDUAL 1-ON-1' : '👥 TEAM MEETING';
  scopeBadge.className = `px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${
    isInd ? 'bg-purple-50 text-purple-700 border-purple-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'
  }`;

  document.getElementById('mom-meeting-status').value = m.meeting_status === 'completed' ? 'completed' : 'completed';
  document.getElementById('mom-highlights').value = m.mom_highlights || '';
  document.getElementById('mom-discussion').value = m.mom_discussion || '';
  document.getElementById('mom-decisions').value = m.mom_decisions || '';
  document.getElementById('mom-action-task-title').value = '';

  // Populate optional action-task dropdowns
  document.getElementById('mom-action-task-project').innerHTML =
    `<option value="">Select Project...</option>` +
    state.projects.map(p => `<option value="${p.id}">${p.title}</option>`).join('');
  document.getElementById('mom-action-task-user').innerHTML =
    `<option value="">Assign To...</option>` +
    state.meta.users.map(u => `<option value="${u.id}">${u.first_name} ${u.last_name}</option>`).join('');

  // Initialize Attendance Map for invited participants
  currentMomAttendanceMap = {};
  const invitedUsers = m.users && m.users.length > 0 ? m.users : state.meta.users;
  invitedUsers.forEach(u => {
    const prev = m.attendance?.[u.id];
    currentMomAttendanceMap[u.id] = {
      status: prev?.status || 'present',
      note: prev?.note || ''
    };
  });

  renderMomAttendanceRollCall(invitedUsers);

  // Guests roll-call
  currentMomGuests = JSON.parse(JSON.stringify(m.guests || []));
  currentMomGuestAttendanceMap = {};
  currentMomGuests.forEach(g => {
    currentMomGuestAttendanceMap[g.id] = { status: m.guest_attendance?.[g.id]?.status || 'pending', note: '' };
  });
  renderMomGuestRollCall();
};

function renderMomAttendanceRollCall(usersList) {
  const container = document.getElementById('mom-attendance-list');
  if (!container) return;
  const statuses = [
    { key: 'present', label: '✓ Present', activeCls: 'bg-emerald-600 text-white border-emerald-600' },
    { key: 'late', label: '🕒 Late', activeCls: 'bg-amber-500 text-white border-amber-500' },
    { key: 'excused', label: 'ℹ Excused', activeCls: 'bg-blue-600 text-white border-blue-600' },
    { key: 'absent', label: '✕ Absent', activeCls: 'bg-red-600 text-white border-red-600' }
  ];

  container.innerHTML = usersList.map(u => {
    const cur = currentMomAttendanceMap[u.id]?.status || 'present';
    const initials = ((u.first_name?.[0] || '') + (u.last_name?.[0] || '')).toUpperCase();
    const btns = statuses.map(st => {
      const isAct = cur === st.key;
      return `
        <button type="button" onclick="setMemberMeetingAttendance(${u.id}, '${st.key}')"
          class="px-2 py-1 rounded-md text-[11px] font-bold border transition ${
            isAct
              ? st.activeCls
              : 'bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-400'
          }">
          ${st.label}
        </button>
      `;
    }).join('');

    return `
      <div class="p-2.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="w-7 h-7 rounded-full bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-bold text-[11px] flex items-center justify-center border border-blue-200 dark:border-blue-800">
            ${initials}
          </span>
          <div>
            <div class="font-bold text-slate-900 dark:text-white leading-tight">${u.first_name} ${u.last_name || ''}</div>
            <div class="text-[10px] text-slate-400">${u.email || ''}</div>
          </div>
        </div>
        <div class="flex items-center gap-1">${btns}</div>
      </div>
    `;
  }).join('');
}

window.setMemberMeetingAttendance = function(userId, statusKey) {
  const uid = Number(userId);
  currentMomAttendanceMap[uid] = { status: statusKey, note: '' };
  const mId = Number(document.getElementById('mom-meeting-id').value);
  const m = state.meetings.find(x => Number(x.id) === mId);
  const invitedUsers = m && m.users && m.users.length > 0 ? m.users : state.meta.users;
  renderMomAttendanceRollCall(invitedUsers);
};

window.markAllMeetingAttendance = function(statusKey = 'present') {
  Object.keys(currentMomAttendanceMap).forEach(uid => {
    currentMomAttendanceMap[uid].status = statusKey;
  });
  Object.keys(currentMomGuestAttendanceMap).forEach(gid => {
    currentMomGuestAttendanceMap[gid].status = statusKey;
  });
  const mId = Number(document.getElementById('mom-meeting-id').value);
  const m = state.meetings.find(x => Number(x.id) === mId);
  const invitedUsers = m && m.users && m.users.length > 0 ? m.users : state.meta.users;
  renderMomAttendanceRollCall(invitedUsers);
  renderMomGuestRollCall();
};

window.closeMeetingMomModal = function() {
  document.getElementById('meeting-mom-modal').classList.add('hidden');
};

// ============================================================================
// END-OF-MONTH EXECUTIVE MEETINGS, ATTENDANCE & MoM REPORT
// ============================================================================
window.loadMonthlyMeetingReport = async function() {
  try {
    const monthInput = document.getElementById('mom-report-month');
    const month = (monthInput && monthInput.value) ? monthInput.value : new Date().toISOString().substring(0, 7);
    const res = await apiFetch(`/api/meetings/monthly-report?month=${month}&workspace_id=${state.selectedWorkspace}`);
    lastMonthlyReportData = res;
    loadMonthlyAiBrief(month);

    const k = res.kpis || {};
    document.getElementById('rep-kpi-total').textContent = k.totalSessions || 0;
    document.getElementById('rep-kpi-split').textContent = `${k.teamMeetingsCount || 0} Team • ${k.individualMeetingsCount || 0} Individual`;
    document.getElementById('rep-kpi-mom').textContent = k.completedWithMom || 0;
    document.getElementById('rep-kpi-attendance').textContent = `${k.overallAttendanceRate || 0}%`;
    document.getElementById('rep-kpi-recurring').textContent = k.activeRecurringRules || 0;

    const digest = res.momDigest || [];
    const highlightsItems = digest.filter(d => d.mom_highlights && d.mom_highlights.trim());
    document.getElementById('rep-kpi-highlights').textContent = highlightsItems.length;

    // 1. Render Attendance Scorecard
    const scTbody = document.getElementById('rep-attendance-scorecard-tbody');
    const scList = res.memberAttendanceScorecard || [];
    if (scList.length === 0) {
      scTbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-slate-400">No attendance data for ${month}.</td></tr>`;
    } else {
      scTbody.innerHTML = scList.map(u => {
        const rateColor = u.attendance_rate >= 85 ? 'text-emerald-600' : (u.attendance_rate >= 60 ? 'text-amber-600' : 'text-red-600');
        return `
          <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40">
            <td class="py-2.5 px-3 font-bold text-slate-900 dark:text-white">${u.name}</td>
            <td class="py-2.5 px-2 text-center font-semibold">${u.invited}</td>
            <td class="py-2.5 px-2 text-center font-bold text-emerald-600">${u.present + u.late}</td>
            <td class="py-2.5 px-2 text-center font-bold text-red-600">${u.absent}</td>
            <td class="py-2.5 px-3 text-right font-bold ${rateColor}">${u.attendance_rate}%</td>
          </tr>
        `;
      }).join('');
    }

    // 1B. Render Guest Appearances & Attendance Scorecard
    const gTbody = document.getElementById('rep-guest-attendance-tbody');
    const gBadge = document.getElementById('rep-guest-summary-badge');
    const gList = res.guestAttendanceScorecard || [];
    if (gBadge) {
      gBadge.textContent = `${k.totalGuestsAttended || 0} / ${k.totalGuestsInvited || 0} Attended`;
    }
    if (gTbody) {
      if (gList.length === 0) {
        gTbody.innerHTML = `<tr><td colspan="5" class="py-5 text-center text-slate-400">No external guests invited in ${month}.</td></tr>`;
      } else {
        gTbody.innerHTML = gList.map(g => {
          const attended = (g.present || 0) + (g.late || 0);
          const rateColor = g.attendance_rate >= 85 ? 'text-emerald-600' : (g.attendance_rate >= 50 ? 'text-amber-600' : 'text-slate-500');
          const appList = (g.appearances || []).map(a => {
            const stCls = a.status === 'present' ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
              : a.status === 'late' ? 'text-amber-700 bg-amber-50 border-amber-200'
              : a.status === 'absent' ? 'text-red-700 bg-red-50 border-red-200'
              : 'text-slate-500 bg-slate-100 border-slate-200';
            return `<span class="inline-block px-1.5 py-0.5 rounded border text-[9px] font-semibold ${stCls}">${a.date}: ${escapeHtml(a.title)} (${a.status.toUpperCase()})</span>`;
          }).join(' ');
          return `
            <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40">
              <td class="py-2.5 px-3">
                <div class="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                  <span>${escapeHtml(g.name)}</span>
                  <span class="px-1.5 py-0.2 rounded bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 text-[9px] font-semibold">GUEST</span>
                </div>
                ${g.email ? `<div class="text-[10px] text-slate-400">${escapeHtml(g.email)}</div>` : ''}
                ${appList ? `<div class="flex flex-wrap gap-1 mt-1">${appList}</div>` : ''}
              </td>
              <td class="py-2.5 px-2 text-center font-semibold align-top">${g.invited}</td>
              <td class="py-2.5 px-2 text-center font-bold text-emerald-600 align-top">${attended}</td>
              <td class="py-2.5 px-2 text-center font-bold text-red-600 align-top">${g.absent || 0}</td>
              <td class="py-2.5 px-3 text-right font-bold ${rateColor} align-top">${g.attendance_rate}%</td>
            </tr>
          `;
        }).join('');
      }
    }

    // 2. Render Monthly Team Highlights & Escalations for Higher Management
    const hlBox = document.getElementById('rep-highlights-digest');
    if (highlightsItems.length === 0) {
      hlBox.innerHTML = `
        <div class="text-center py-8 text-slate-400">
          No team highlights recorded for ${month} yet. Click <strong>"📝 Attendance & MoM"</strong> on any meeting to record key highlights raised by the team.
        </div>
      `;
    } else {
      hlBox.innerHTML = highlightsItems.map(item => `
        <div class="p-3.5 rounded-xl bg-amber-50/60 dark:bg-slate-900 border border-amber-200 dark:border-slate-700">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 font-bold text-[10px]">
                ${item.date} • ${item.scope === 'individual' ? '👤 1-on-1' : '👥 Team'}
              </span>
              <strong class="text-slate-900 dark:text-white text-xs">${item.title}</strong>
            </div>
            <button onclick="openMeetingMomModal(${item.id})" class="text-[11px] text-blue-600 hover:underline font-semibold">Edit MoM</button>
          </div>
          <p class="text-slate-800 dark:text-slate-200 whitespace-pre-line leading-relaxed font-medium">${item.mom_highlights}</p>
          ${item.mom_decisions ? `<div class="mt-2 pt-2 border-t border-amber-200/60 dark:border-slate-700 text-[11px] text-emerald-700 dark:text-emerald-400"><strong>Decision / Action:</strong> ${item.mom_decisions}</div>` : ''}
        </div>
      `).join('');
    }

    // 3. Render Complete Chronological Minutes of Meeting (MoM) Ledger
    const ledgerEl = document.getElementById('rep-mom-timeline-list');
    if (digest.length === 0) {
      ledgerEl.innerHTML = `<p class="text-center py-8 text-slate-400">No meetings scheduled in ${month}.</p>`;
    } else {
      ledgerEl.innerHTML = digest.map(m => {
        const pBadges = (m.participants || []).map(p => {
          let cls = p.role_type === 'guest'
            ? 'bg-purple-50 text-purple-700 border-purple-200'
            : 'bg-slate-100 text-slate-600 border-slate-200';
          let icon = p.role_type === 'guest' ? '🌐' : '•';
          if (p.status === 'present') { cls = 'bg-emerald-50 text-emerald-700 border-emerald-200'; icon = p.role_type === 'guest' ? '🌐✓' : '✓'; }
          else if (p.status === 'late') { cls = 'bg-amber-50 text-amber-700 border-amber-200'; icon = p.role_type === 'guest' ? '🌐🕒' : '🕒'; }
          else if (p.status === 'absent') { cls = 'bg-red-50 text-red-700 border-red-200'; icon = p.role_type === 'guest' ? '🌐✕' : '✕'; }
          else if (p.status === 'excused') { cls = 'bg-blue-50 text-blue-700 border-blue-200'; icon = p.role_type === 'guest' ? '🌐ℹ' : 'ℹ'; }
          return `<span class="px-2 py-0.5 rounded border text-[11px] font-semibold ${cls}">${icon} ${escapeHtml(p.name)} (${p.status.toUpperCase()})</span>`;
        }).join(' ');

        return `
          <div class="p-4 rounded-xl bg-slate-50/70 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-700 pb-2.5">
              <div>
                <div class="flex items-center gap-2">
                  <span class="font-mono font-bold text-slate-700 dark:text-slate-300">${m.date} (${formatTime12h(m.start_time)} – ${formatTime12h(m.end_time)})</span>
                  <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase ${m.scope === 'individual' ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800'}">
                    ${m.scope === 'individual' ? '👤 Individual 1-on-1' : '👥 Team Meeting'}
                  </span>
                  ${m.is_recurring ? `<span class="text-[10px] font-bold text-emerald-600">🔁 ${m.recurring_frequency}</span>` : ''}
                </div>
                <h5 class="text-sm font-bold text-slate-900 dark:text-white mt-1">${m.title}</h5>
              </div>
              <button onclick="openMeetingMomModal(${m.id})" class="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 hover:border-blue-500 font-semibold text-xs">
                📝 Update Attendance / MoM
              </button>
            </div>

            <div>
              <span class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Attendance Roll-Call:</span>
              <div class="flex flex-wrap gap-1.5">${pBadges || '<span class="text-slate-400">No participants listed</span>'}</div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
              <div class="p-3 rounded-lg bg-amber-50/50 dark:bg-slate-800 border border-amber-200/70 dark:border-slate-700">
                <span class="block text-[10px] font-bold uppercase text-amber-800 dark:text-amber-300 mb-1">⭐ Key Team Highlights</span>
                <p class="text-slate-800 dark:text-slate-200 whitespace-pre-line">${m.mom_highlights || 'No highlights logged yet.'}</p>
              </div>
              <div class="p-3 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                <span class="block text-[10px] font-bold uppercase text-slate-500 mb-1">💬 Discussion Minutes (MoM)</span>
                <p class="text-slate-700 dark:text-slate-300 whitespace-pre-line">${m.mom_discussion || 'No discussion minutes recorded yet.'}</p>
              </div>
              <div class="p-3 rounded-lg bg-emerald-50/50 dark:bg-slate-800 border border-emerald-200/70 dark:border-slate-700">
                <span class="block text-[10px] font-bold uppercase text-emerald-800 dark:text-emerald-300 mb-1">✅ Management Decisions & Actions</span>
                <p class="text-slate-800 dark:text-slate-200 whitespace-pre-line">${m.mom_decisions || 'No action decisions logged yet.'}</p>
              </div>
            </div>
          </div>
        `;
      }).join('');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.exportMonthlyMomCSV = function() {
  if (!lastMonthlyReportData || !lastMonthlyReportData.momDigest) {
    showToast('Open the End-of-Month Report first', 'error');
    return;
  }
  const rows = [['Meeting ID', 'Date', 'Time Slot', 'Type', 'Title', 'Workspace', 'Team Attendance', 'Guest Appearances', 'Team Highlights', 'Discussion Minutes (MoM)', 'Action Decisions']];
  lastMonthlyReportData.momDigest.forEach(m => {
    const teamAttStr = (m.participants || []).filter(p => p.role_type !== 'guest').map(p => `${p.name}: ${p.status.toUpperCase()}`).join('; ');
    const guestAttStr = (m.participants || []).filter(p => p.role_type === 'guest').map(p => `${p.name}: ${p.status.toUpperCase()}`).join('; ');
    rows.push([
      m.id,
      m.date,
      `${m.start_time}-${m.end_time}`,
      m.scope,
      m.title,
      m.workspace_title,
      teamAttStr,
      guestAttStr || 'None',
      m.mom_highlights || '',
      m.mom_discussion || '',
      m.mom_decisions || ''
    ]);
  });
  downloadCSV(`executive-monthly-mom-report-${lastMonthlyReportData.month}.csv`, rows);
};

window.deleteMeeting = async function(id) {
  const m = (state.meetings || []).find(x => Number(x.id) === Number(id));
  let url = `/api/meetings/${id}`;
  if (m && m.is_recurring) {
    const delAll = confirm(
      `Delete recurring meeting "${m.title}"?\n\n` +
      `Click OK to delete ALL upcoming meetings & stop this recurring series.\n` +
      `Click Cancel to choose deleting ONLY this single meeting.`
    );
    if (delAll) {
      url = `/api/meetings/${id}?scope=series`;
    } else {
      if (!confirm(`Delete ONLY this single occurrence of "${m.title}" (${String(m.start_date_time || '').substring(0, 10)})?`)) return;
    }
  } else {
    if (!confirm(`Permanently delete ${m ? `"${m.title}"` : 'this meeting'}?`)) return;
  }
  try {
    const res = await apiFetch(url, { method: 'DELETE' });
    showToast(res.message || 'Meeting deleted');
    if (typeof closeMeetingMomModal === 'function') closeMeetingMomModal();
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteMeetingFromMom = function() {
  const id = Number(document.getElementById('mom-meeting-id')?.value);
  if (id) deleteMeeting(id);
};

// ============================================================================
// TAB 5: TEAM & WORKLOAD
// ============================================================================
// ============================================================================
// WEEKLY & MONTHLY TEAM WORKLOAD & ALIGNMENT REPORT
// ============================================================================
const workloadReportState = {
  tabMode: 'workload',
  period: 'weekly', // 'weekly' | 'monthly'
  weekOffsetDays: 0,
  lastData: null,
  chart: null
};

window.openWorkloadReportView = function() {
  // Even if Team sidebar tab is hidden for a non-admin, allow opening if permitted, else show toast
  const teamNavBtn = document.querySelector('.nav-tab[data-tab="team"]');
  if (teamNavBtn && teamNavBtn.classList.contains('hidden')) {
    showToast('Workload reports require Team Management permission.', 'error');
    return;
  }
  switchTab('team');
  setTeamTabMode('workload');
};

window.setTeamTabMode = function(mode) {
  workloadReportState.tabMode = mode;
  const wlView = document.getElementById('team-subview-workload');
  const dirView = document.getElementById('team-subview-directory');
  const btnWl = document.getElementById('btn-team-mode-workload');
  const btnDir = document.getElementById('btn-team-mode-directory');

  if (mode === 'directory') {
    wlView?.classList.add('hidden');
    dirView?.classList.remove('hidden');
    if (btnDir) btnDir.className = 'px-3 py-1.5 rounded-md bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs';
    if (btnWl) btnWl.className = 'px-3 py-1.5 rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900';
  } else {
    dirView?.classList.add('hidden');
    wlView?.classList.remove('hidden');
    if (btnWl) btnWl.className = 'px-3 py-1.5 rounded-md bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs';
    if (btnDir) btnDir.className = 'px-3 py-1.5 rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900';
    loadWorkloadReport();
  }
};

window.setWorkloadReportPeriod = function(period) {
  workloadReportState.period = period;
  const btnW = document.getElementById('wl-btn-weekly');
  const btnM = document.getElementById('wl-btn-monthly');
  const ctrlW = document.getElementById('wl-weekly-controls');
  const ctrlM = document.getElementById('wl-monthly-controls');

  if (period === 'monthly') {
    if (btnM) btnM.className = 'px-3 py-1.5 rounded-md bg-blue-600 text-white shadow-xs';
    if (btnW) btnW.className = 'px-3 py-1.5 rounded-md text-slate-600 dark:text-slate-300';
    ctrlW?.classList.add('hidden');
    ctrlM?.classList.remove('hidden');
    const mp = document.getElementById('wl-month-picker');
    if (mp && !mp.value) mp.value = new Date().toISOString().substring(0, 7);
  } else {
    if (btnW) btnW.className = 'px-3 py-1.5 rounded-md bg-blue-600 text-white shadow-xs';
    if (btnM) btnM.className = 'px-3 py-1.5 rounded-md text-slate-600 dark:text-slate-300';
    ctrlM?.classList.add('hidden');
    ctrlW?.classList.remove('hidden');
  }
  loadWorkloadReport();
};

window.shiftWorkloadWeek = function(deltaDays) {
  workloadReportState.weekOffsetDays = deltaDays === 0 ? 0 : workloadReportState.weekOffsetDays + deltaDays;
  loadWorkloadReport();
};

window.loadWorkloadReport = async function() {
  const tbody = document.getElementById('wl-members-tbody');
  if (!tbody) return;

  try {
    const params = new URLSearchParams({
      period: workloadReportState.period,
      workspace_id: state.selectedWorkspace
    });

    if (workloadReportState.period === 'monthly') {
      const mp = document.getElementById('wl-month-picker');
      const mVal = (mp && mp.value) ? mp.value : new Date().toISOString().substring(0, 7);
      params.set('month', mVal);
    } else {
      const d = new Date();
      d.setDate(d.getDate() + workloadReportState.weekOffsetDays);
      params.set('date', localDateStr(d));
    }

    const res = await apiFetch(`/api/reports/workload?${params.toString()}`);
    workloadReportState.lastData = res;

    document.getElementById('wl-period-label').textContent = res.periodLabel || `${res.startDate} – ${res.endDate}`;

    const k = res.kpis || {};
    const alignEl = document.getElementById('wl-kpi-alignment');
    alignEl.textContent = `${k.avgAlignmentScore ?? 100}%`;
    alignEl.className = `text-2xl font-bold mt-1 ${(k.avgAlignmentScore || 0) >= 80 ? 'text-emerald-600' : ((k.avgAlignmentScore || 0) >= 60 ? 'text-amber-600' : 'text-red-600')}`;
    document.getElementById('wl-kpi-aligned-split').textContent = `${k.alignedMembers || 0} / ${k.totalMembers || 0} members aligned`;
    document.getElementById('wl-kpi-completion').textContent = `${k.completionRate || 0}%`;
    document.getElementById('wl-kpi-tasks-split').textContent = `${k.completedTasks || 0} / ${k.totalTasks || 0} tasks done`;
    document.getElementById('wl-kpi-overdue').textContent = k.overdueTasks || 0;
    document.getElementById('wl-kpi-overloaded').textContent = k.overloadedMembers || 0;
    document.getElementById('wl-kpi-available').textContent = k.availableMembers || 0;
    document.getElementById('wl-kpi-hours').textContent = `${k.totalScheduledHours || 0}h`;

    const members = res.members || [];

    // 1. Render Chart.js Workload Bar Chart
    const canvas = document.getElementById('chart-workload-report');
    if (canvas) {
      if (workloadReportState.chart) workloadReportState.chart.destroy();
      const isDark = state.theme === 'dark';
      const gridColor = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(148,163,184,0.2)';
      const tickColor = isDark ? '#cbd5e1' : '#475569';

      workloadReportState.chart = new Chart(canvas, {
        type: 'bar',
        data: {
          labels: members.map(m => m.name.split(' ')[0]),
          datasets: [
            { label: 'Completed', data: members.map(m => m.completed_tasks), backgroundColor: '#10b981', borderRadius: 4 },
            { label: 'In Progress / Planned', data: members.map(m => Math.max(0, m.open_tasks - m.overdue_tasks)), backgroundColor: '#3b82f6', borderRadius: 4 },
            { label: 'Overdue', data: members.map(m => m.overdue_tasks), backgroundColor: '#ef4444', borderRadius: 4 }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { position: 'top', labels: { color: tickColor, boxWidth: 12, font: { size: 11 } } }
          },
          scales: {
            x: { stacked: true, ticks: { color: tickColor }, grid: { display: false } },
            y: { stacked: true, beginAtZero: true, ticks: { stepSize: 1, color: tickColor }, grid: { color: gridColor } }
          }
        }
      });
    }

    // 2. Render Member Alignment & Capacity Table
    if (members.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-slate-400">No active team members found in this scope.</td></tr>`;
      return;
    }

    tbody.innerHTML = members.map(m => {
      const capCls = m.capacity_status === 'Overloaded'
        ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300'
        : (m.capacity_status === 'Available'
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300'
          : 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300');

      const alignCls = m.alignment_status === 'Aligned'
        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
        : (m.alignment_status === 'Needs Attention'
          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
          : 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300');

      const barColor = m.alignment_score >= 82 ? 'bg-emerald-500' : (m.alignment_score >= 60 ? 'bg-amber-500' : 'bg-red-500');

      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
          <td class="py-3 px-4">
            <div class="font-bold text-slate-900 dark:text-white">${m.name}</div>
            <div class="text-[11px] text-slate-500">${m.role_name} • ${m.active_projects} project(s)</div>
          </td>
          <td class="py-3 px-3 text-center">
            <div class="inline-flex items-center gap-1.5 font-mono text-[11px]">
              <span class="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-bold" title="Open Tasks">${m.open_tasks} Open</span>
              <span class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-bold" title="Completed Tasks">${m.completed_tasks} Done</span>
              ${m.overdue_tasks > 0 ? `<span class="px-1.5 py-0.5 rounded bg-red-50 text-red-700 border border-red-200 font-bold" title="Overdue">${m.overdue_tasks} Overdue</span>` : ''}
            </div>
          </td>
          <td class="py-3 px-3 text-center">
            <span class="px-2.5 py-1 rounded-full border text-[11px] font-bold ${capCls}">${m.capacity_status}</span>
          </td>
          <td class="py-3 px-3 text-center font-mono font-bold text-slate-700 dark:text-slate-200">
            ${m.scheduled_hours}h
          </td>
          <td class="py-3 px-3 min-w-[130px]">
            <div class="flex items-center justify-between text-[11px] mb-1">
              <span class="px-1.5 py-0.2 rounded font-bold text-[10px] ${alignCls}">${m.alignment_status}</span>
              <span class="font-bold text-slate-800 dark:text-slate-100">${m.alignment_score}%</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div class="h-full ${barColor}" style="width:${m.alignment_score}%"></div>
            </div>
          </td>
          <td class="py-3 px-3 text-[11px] text-slate-600 dark:text-slate-300 max-w-xs">
            ${m.recommendation}
            ${m.meeting_attendance_rate !== null ? `<div class="text-[10px] text-slate-400 mt-0.5">Meetings Attendance: ${m.meeting_attendance_rate}%</div>` : ''}
          </td>
          <td class="py-3 px-4 text-right">
            <button type="button" onclick="inspectWorkloadMemberTasks(${m.user_id})"
              class="px-2.5 py-1.5 rounded-lg bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 font-semibold text-[11px] hover:bg-blue-100">
              Inspect (${m.total_tasks})
            </button>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.inspectWorkloadMemberTasks = function(userId) {
  const data = workloadReportState.lastData;
  if (!data) return;
  const m = (data.members || []).find(x => Number(x.user_id) === Number(userId));
  if (!m) return;

  const box = document.getElementById('wl-member-drilldown-box');
  const titleEl = document.getElementById('wl-drilldown-title');
  const listEl = document.getElementById('wl-drilldown-list');
  box.classList.remove('hidden');
  titleEl.textContent = `${m.name} — ${m.total_tasks} Task(s) in ${data.periodLabel} (${m.alignment_status} • ${m.alignment_score}%)`;

  if (!m.tasks || m.tasks.length === 0) {
    listEl.innerHTML = `<p class="md:col-span-2 text-center py-6 text-slate-400">No tasks assigned in this period. This member has available capacity.</p>`;
  } else {
    listEl.innerHTML = m.tasks.map(t => `
      <div onclick="openDiscussionModal('task', ${t.id})"
        class="cursor-pointer p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border ${t.is_overdue ? 'border-red-300 dark:border-red-800' : (t.is_done ? 'border-emerald-200 dark:border-emerald-900' : 'border-slate-200 dark:border-slate-700')} hover:border-blue-400 transition flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="font-bold text-slate-900 dark:text-white truncate ${t.is_done ? 'line-through text-slate-400' : ''}">${t.title}</div>
          <div class="text-[11px] text-slate-500">${t.project_title} • Due: ${t.due_date || '—'}</div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${t.is_overdue ? `<span class="px-1.5 py-0.5 rounded bg-red-100 text-red-700 font-bold text-[10px]">OVERDUE</span>` : ''}
          <span class="px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(t.status_color)}">${t.status_title}</span>
        </div>
      </div>
    `).join('');
  }
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

window.exportWorkloadReportCSV = function() {
  const data = workloadReportState.lastData;
  if (!data || !data.members) {
    showToast('Load the workload report first', 'error');
    return;
  }
  const rows = [['Member', 'Role', 'Active Projects', 'Total Tasks', 'Open', 'In Progress', 'Completed', 'Overdue', 'Completion %', 'Scheduled Hours', 'Capacity Status', 'Alignment Score %', 'Alignment Status', 'Management Insight']];
  data.members.forEach(m => {
    rows.push([
      m.name, m.role_name, m.active_projects, m.total_tasks, m.open_tasks,
      m.in_progress_tasks, m.completed_tasks, m.overdue_tasks, `${m.completion_rate}%`,
      m.scheduled_hours, m.capacity_status, `${m.alignment_score}%`, m.alignment_status, m.recommendation
    ]);
  });
  downloadCSV(`team-workload-alignment-${data.period}-${data.startDate}.csv`, rows);
};

function renderTeamTable() {
  const workloadMap = {};
  (state.overview?.teamWorkload || []).forEach(w => { workloadMap[w.id] = w; });

  const tbody = document.getElementById('team-table-tbody');
  tbody.innerHTML = state.meta.users.map(u => {
    const wl = workloadMap[u.id] || {};
    const initials = ((u.first_name?.[0] || '') + (u.last_name?.[0] || '')).toUpperCase();
    return `
      <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
        <td class="py-3.5 px-4">
          <div class="flex items-center gap-3">
            <div class="w-8 h-8 rounded-full bg-blue-50 dark:bg-blue-900/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 flex items-center justify-center font-bold text-xs">
              ${initials}
            </div>
            <div>
              <div class="font-bold text-slate-900 dark:text-white text-sm">${u.first_name} ${u.last_name}</div>
              <div class="text-[11px] text-slate-400">User ID #${u.id}</div>
            </div>
          </div>
        </td>
        <td class="py-3.5 px-3">
          <div class="text-slate-800 dark:text-slate-200">${u.email}</div>
          <div class="text-[11px] text-slate-400">${u.phone || '—'}</div>
        </td>
        <td class="py-3.5 px-3">
          <span class="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-700 text-slate-800 dark:text-slate-200 font-semibold text-[11px]">
            ${u.role_names || 'Member'}
          </span>
        </td>
        <td class="py-3.5 px-3">
          ${Number(u.status) === 1
            ? `<span class="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-medium">Active</span>`
            : `<span class="px-2 py-0.5 rounded bg-red-50 text-red-700 border border-red-200 text-[11px] font-medium">Inactive</span>`}
        </td>
        <td class="py-3.5 px-3 text-center font-bold">${wl.assigned_projects || 0}</td>
        <td class="py-3.5 px-3 text-center font-bold text-blue-600">${wl.open_tasks || 0}</td>
        <td class="py-3.5 px-3 text-center font-bold text-emerald-600">${wl.completed_tasks || 0}</td>
        <td class="py-3.5 px-4 text-right space-x-1">
          <button onclick="openNotifyModal([${u.id}])" class="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 text-xs font-medium">
            ✉ Email
          </button>
          <button onclick="filterTasksByMember(${u.id})" class="px-2.5 py-1 rounded bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-medium">
            View Tasks
          </button>
          <button onclick="openUserModal(${u.id})" class="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 text-xs font-medium">
            Edit
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

// ============================================================================
// TAB 6: CLIENTS
// ============================================================================
function renderClientsTable() {
  const tbody = document.getElementById('clients-table-tbody');
  if (!state.meta.clients || state.meta.clients.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="py-8 text-center text-slate-400">No clients added yet. Click "Add Client" to create one.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.meta.clients.map(c => `
    <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 transition">
      <td class="py-3.5 px-4 font-bold text-slate-900 dark:text-white">${c.first_name} ${c.last_name || ''}</td>
      <td class="py-3.5 px-3 text-slate-600 dark:text-slate-300">${c.company || '—'}</td>
      <td class="py-3.5 px-3">
        <div>${c.email}</div>
        <div class="text-[11px] text-slate-400">${c.phone || ''}</div>
      </td>
      <td class="py-3.5 px-3">
        <span class="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px]">Active</span>
      </td>
      <td class="py-3.5 px-3 text-center font-semibold">${c.projects_count || 0}</td>
      <td class="py-3.5 px-4 text-right">
        <button onclick="deleteClient(${c.id})" class="px-2.5 py-1 rounded bg-red-50 text-red-600 border border-red-200 text-xs">Delete</button>
      </td>
    </tr>
  `).join('');
}

window.openClientModal = function() {
  document.getElementById('client-modal').classList.remove('hidden');
  document.getElementById('client-form').reset();
};

window.closeClientModal = function() {
  document.getElementById('client-modal').classList.add('hidden');
};

window.deleteClient = async function(id) {
  if (!confirm('Delete this client?')) return;
  try {
    await apiFetch(`/api/clients/${id}`, { method: 'DELETE' });
    showToast('Client deleted');
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ============================================================================
// TAB 7: WORKSPACES
// ============================================================================
let deleteWsTimer = null;
let deleteWsVerifiedPassword = '';

function renderWorkspacesGrid() {
  const grid = document.getElementById('workspaces-cards-grid');
  const canEditWs = Boolean(state.user?.isStrictAdmin || (state.user?.permissions || []).includes('edit_workspaces'));
  const canDeleteWs = Boolean(state.user?.isStrictAdmin || (state.user?.permissions || []).includes('delete_workspaces'));

  grid.innerHTML = state.meta.workspaces.map(w => `
    <div class="p-5 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-sm flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between mb-2">
          <span class="text-xs text-slate-400 font-mono">ID #${w.id}</span>
          <div class="flex items-center gap-1.5">
            ${Number(w.is_primary) === 1
              ? `<span class="px-2 py-0.5 rounded bg-blue-50 text-blue-700 text-[10px] font-semibold border border-blue-200">Primary</span>`
              : ''}
            ${canEditWs ? `<button type="button" onclick="openWorkspaceModal(${w.id})" title="Edit Workspace" class="px-2 py-0.5 rounded bg-slate-50 hover:bg-slate-100 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-600 text-[10px] font-semibold transition">Edit</button>` : ''}
            ${canDeleteWs ? `<button type="button" onclick="openDeleteWorkspaceModal(${w.id})" title="Delete Workspace" class="px-2 py-0.5 rounded bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 text-[10px] font-semibold transition">Delete</button>` : ''}
          </div>
        </div>
        <h4 class="text-base font-bold text-slate-900 dark:text-white mb-4">${w.title}</h4>
        <div class="grid grid-cols-3 gap-2 text-center p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
          <div>
            <div class="text-base font-bold text-slate-900 dark:text-white">${w.projects_count || 0}</div>
            <div class="text-[10px] text-slate-500">Projects</div>
          </div>
          <div>
            <div class="text-base font-bold text-slate-900 dark:text-white">${w.tasks_count || 0}</div>
            <div class="text-[10px] text-slate-500">Tasks</div>
          </div>
          <div>
            <div class="text-base font-bold text-slate-900 dark:text-white">${w.users_count || 0}</div>
            <div class="text-[10px] text-slate-500">Members</div>
          </div>
        </div>
      </div>
      <div class="mt-4 pt-3 border-t border-slate-100 dark:border-slate-700">
        <button onclick="selectWorkspaceScope('${w.id}')"
          class="w-full py-2 rounded-lg bg-slate-100 dark:bg-slate-700 hover:bg-blue-600 hover:text-white text-slate-700 dark:text-slate-200 text-xs font-semibold transition">
          Switch to This Workspace
        </button>
      </div>
    </div>
  `).join('');

  // Render 30-Day Deletion Safety Hold panel if any workspaces are scheduled for deletion
  const pendingBox = document.getElementById('workspaces-pending-deletion-box');
  const pendingList = document.getElementById('workspaces-pending-deletion-list');
  const pending = state.meta.pendingDeletionWorkspaces || [];
  if (pendingBox && pendingList) {
    if (pending.length === 0) {
      pendingBox.classList.add('hidden');
    } else {
      pendingBox.classList.remove('hidden');
      const nowMs = Date.now();
      pendingList.innerHTML = pending.map(item => {
        const purgeDt = new Date(item.purge_at);
        const daysLeft = Math.max(0, Math.ceil((purgeDt.getTime() - nowMs) / (1000 * 60 * 60 * 24)));
        const purgeStr = isNaN(purgeDt.getTime()) ? '—' : localDateStr(purgeDt);
        return `
          <div class="p-4 rounded-xl bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700 flex flex-col justify-between gap-3 shadow-xs">
            <div>
              <div class="flex items-center justify-between gap-2 mb-1">
                <span class="font-mono text-[10px] text-slate-400">ID #${item.workspace_id}</span>
                <span class="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 font-bold text-[10px]">
                  ⏳ ${daysLeft} day(s) left
                </span>
              </div>
              <div class="text-sm font-bold text-slate-900 dark:text-white">${item.title}</div>
              <div class="text-[11px] text-slate-500 mt-1">
                ${item.projects_count || 0} Projects • ${item.tasks_count || 0} Tasks • ${item.users_count || 0} Members
              </div>
              <div class="text-[10px] text-slate-400 mt-1">
                Scheduled by ${item.requested_by_name || 'Admin'} • Permanent removal: <strong>${purgeStr}</strong>
              </div>
            </div>
            <button type="button" onclick="restoreWorkspace(${item.workspace_id})"
              class="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs transition shadow-xs">
              ↩ Stop Deletion & Restore Workspace
            </button>
          </div>
        `;
      }).join('');
    }
  }
}

window.openDeleteWorkspaceModal = function(wsId) {
  const ws = state.meta.workspaces.find(w => Number(w.id) === Number(wsId));
  if (!ws) return;
  if (deleteWsTimer) { clearInterval(deleteWsTimer); deleteWsTimer = null; }
  deleteWsVerifiedPassword = '';

  document.getElementById('del-ws-id').value = ws.id;
  document.getElementById('del-ws-target-name').textContent = `Workspace: "${ws.title}" (#${ws.id}) — ${ws.projects_count || 0} projects, ${ws.tasks_count || 0} tasks`;
  document.getElementById('del-ws-password').value = '';
  document.getElementById('del-ws-pass-error').classList.add('hidden');
  document.getElementById('del-ws-step-1').classList.remove('hidden');
  document.getElementById('del-ws-step-2').classList.add('hidden');
  document.getElementById('del-ws-step-3').classList.add('hidden');
  document.getElementById('delete-workspace-modal').classList.remove('hidden');
  setTimeout(() => document.getElementById('del-ws-password')?.focus(), 50);
};

window.closeDeleteWorkspaceModal = function() {
  if (deleteWsTimer) { clearInterval(deleteWsTimer); deleteWsTimer = null; }
  deleteWsVerifiedPassword = '';
  document.getElementById('delete-workspace-modal').classList.add('hidden');
};

window.verifyDeleteWorkspacePassword = async function() {
  const pwdEl = document.getElementById('del-ws-password');
  const errEl = document.getElementById('del-ws-pass-error');
  const btn = document.getElementById('del-ws-verify-btn');
  const password = pwdEl.value;
  errEl.classList.add('hidden');

  if (!password) {
    errEl.textContent = 'Please enter your account password.';
    errEl.classList.remove('hidden');
    return;
  }

  try {
    btn.disabled = true;
    btn.textContent = 'Verifying...';
    await apiFetch('/api/auth/verify-password', {
      method: 'POST',
      body: JSON.stringify({ password })
    });
    deleteWsVerifiedPassword = password;

    // Move to Step 2: 30-second cool-down timer
    document.getElementById('del-ws-step-1').classList.add('hidden');
    document.getElementById('del-ws-step-2').classList.remove('hidden');

    let secondsLeft = 30;
    const numEl = document.getElementById('del-ws-countdown-num');
    const barEl = document.getElementById('del-ws-countdown-bar');
    numEl.textContent = secondsLeft;
    barEl.style.width = '100%';

    deleteWsTimer = setInterval(() => {
      secondsLeft--;
      numEl.textContent = Math.max(0, secondsLeft);
      barEl.style.width = `${Math.max(0, (secondsLeft / 30) * 100)}%`;
      if (secondsLeft <= 0) {
        clearInterval(deleteWsTimer);
        deleteWsTimer = null;
        // Move to Step 3: "Take a sigh of relief — are you sure?"
        document.getElementById('del-ws-step-2').classList.add('hidden');
        document.getElementById('del-ws-step-3').classList.remove('hidden');
        showToast('Take a sigh of relief — please confirm if you want to hold this workspace for 30 days.');
      }
    }, 1000);
  } catch (err) {
    errEl.textContent = err.message || 'Incorrect password.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify Password →';
  }
};

window.confirmScheduleDeleteWorkspace = async function() {
  const wsId = Number(document.getElementById('del-ws-id').value);
  const btn = document.getElementById('del-ws-confirm-btn');
  try {
    btn.disabled = true;
    btn.textContent = 'Scheduling 30-Day Hold...';
    const res = await apiFetch(`/api/workspaces/${wsId}/schedule-delete`, {
      method: 'POST',
      body: JSON.stringify({ password: deleteWsVerifiedPassword })
    });
    if (String(state.selectedWorkspace) === String(wsId)) {
      state.selectedWorkspace = 'all';
      localStorage.setItem('ceo_workspace', 'all');
    }
    closeDeleteWorkspaceModal();
    showToast(res.message);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Yes, Hold for 30 Days & Hide';
  }
};

window.restoreWorkspace = async function(wsId) {
  try {
    const res = await apiFetch(`/api/workspaces/${wsId}/restore`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    showToast(res.message);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.selectWorkspaceScope = async function(wsId) {
  state.selectedWorkspace = String(wsId);
  localStorage.setItem('ceo_workspace', state.selectedWorkspace);
  await loadAllData();
  switchTab('overview');
  showToast('Workspace switched');
};

// ============================================================================
// TAB 8: AUTO-CRON & EMAIL ENGINE
// ============================================================================
function renderCronTab() {
  const cd = state.cronDetails;
  if (!cd) return;
  const cs = cd.cronState || {};

  document.getElementById('cron-last-run').textContent = cs.lastRunAt || 'Running (60s interval)';
  document.getElementById('cron-rec-count').textContent = cs.recurringProcessed || 0;
  document.getElementById('cron-rem-count').textContent = (cs.remindersSent || 0) + (cs.meetingAlertsSent || 0);
  document.getElementById('cron-email-count').textContent = cs.emailsDispatched || 0;

  // Holiday & Off-Day Protection Live Status Banner
  const holBanner = document.getElementById('cron-holiday-banner');
  const calCfg = cd.holidayCalendar || state.meta?.holidayCalendar;
  const todayOff = cd.todayOffInfo || state.meta?.todayOffInfo;
  if (holBanner && calCfg) {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const offDaysText = (calCfg.weekly_off_days || []).map(d => dayNames[d]).join(', ') || 'None';
    const upcomingHols = (calCfg.holidays || []).filter(h => h.date >= (cd.serverToday || '')).slice(0, 2);
    const nextHolText = upcomingHols.length
      ? ` • Next Holiday: <strong>${upcomingHols.map(h => `${h.date} (${escapeHtml(h.name)})`).join(', ')}</strong>`
      : '';
    if (todayOff && todayOff.isOff) {
      holBanner.className = 'p-3.5 rounded-xl border border-purple-300 dark:border-purple-700 bg-purple-50 dark:bg-purple-950/30 text-purple-900 dark:text-purple-200 text-xs flex flex-wrap items-center justify-between gap-2';
      holBanner.innerHTML = `
        <div>🏖 <strong>Today is ${escapeHtml(todayOff.label)}</strong> — Auto-recurring tasks &amp; reminder emails are automatically paused so the team is not disturbed.</div>
        <button onclick="openHolidaySettingsFromCron()" class="px-2.5 py-1 rounded bg-purple-600 text-white font-semibold text-[11px]">Manage Holidays</button>
      `;
    } else {
      holBanner.className = 'p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 text-xs flex flex-wrap items-center justify-between gap-2';
      holBanner.innerHTML = `
        <div>🏖 <strong>Holiday Protection Active (UAE GMT+4):</strong> Weekly Off: <strong>${offDaysText}</strong> • Public Holidays: <strong>${(calCfg.holidays || []).length}</strong>${nextHolText}</div>
        <button onclick="openHolidaySettingsFromCron()" class="text-purple-600 dark:text-purple-400 font-semibold hover:underline">Configure Holidays →</button>
      `;
    }
    holBanner.classList.remove('hidden');
  }

  const recListEl = document.getElementById('cron-recurring-list');
  const recItems = cd.recurringTasks || [];
  const remItems = cd.reminders || [];

  if (recItems.length === 0 && remItems.length === 0) {
    recListEl.innerHTML = `<p class="text-slate-400 py-4 text-center">No recurring tasks or automated reminders configured yet. Open "+ Task" and check "Repeat Task Automatically" or "Send Automated Email Reminder".</p>`;
  } else {
    const activeRecCount = recItems.filter(r => Number(r.is_active) === 1).length;
    const recSectionHeader = `
      <div class="flex items-center justify-between pt-1 pb-1.5 border-b border-slate-200 dark:border-slate-700">
        <div>
          <span class="text-[11px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">🔁 Auto-Recurring Task Creators (${activeRecCount} active)</span>
          <div class="text-[10px] text-slate-500">Automatically generates a fresh task copy, preserves time slot & assignees, and emails the team</div>
        </div>
      </div>
    `;

    const recHtml = recItems.length === 0
      ? `<div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 text-[11px] text-slate-500 text-center">No Auto-Recurring Task Creators enabled yet. Click <strong>+ Enable Auto-Create</strong> on a reminder below or check <em>Repeat Task Automatically</em> when editing any task.</div>`
      : recItems.map(rt => {
          const isActive = Number(rt.is_active) === 1;
          const maxOcc = rt.number_of_occurrences ? ` / ${rt.number_of_occurrences}` : ' (∞)';
          const lastCreated = rt.last_created_at ? String(rt.last_created_at).substring(0, 16).replace('T', ' ') : 'Not yet generated';
          return `
            <div class="p-3 rounded-lg ${isActive ? 'bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/60' : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-700 opacity-75'} border flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-700 font-semibold text-[10px]">🔁 RECURRING (${(rt.frequency || 'daily').toUpperCase()})</span>
                  ${isActive
                    ? `<span class="px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 font-semibold text-[10px]">📅 Next Auto-Create: ${rt.next_run_date || 'Today'}</span>`
                    : `<span class="px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 font-semibold text-[10px]">⏸ PAUSED</span>`
                  }
                  ${rt.time_slot ? `<span class="px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 text-[10px]">🕒 ${rt.time_slot}</span>` : ''}
                </div>
                <div class="font-bold text-slate-900 dark:text-white mt-1.5">${escapeHtml(rt.task_title)}</div>
                <div class="text-[11px] text-slate-500 mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span>Project: <strong>${escapeHtml(rt.project_title || '—')}</strong></span>
                  <span>Team: <strong>${escapeHtml(rt.assignees || 'Unassigned')}</strong></span>
                </div>
                <div class="text-[10px] text-slate-400 mt-1 flex flex-wrap gap-x-3">
                  <span>Generated: <strong class="text-slate-600 dark:text-slate-300">${rt.completed_occurrences || 1}${maxOcc}</strong></span>
                  <span>Last created: <strong class="text-slate-600 dark:text-slate-300">${lastCreated}</strong></span>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button onclick="spawnRecurringTaskNow(${rt.id})" title="Test & immediately generate the next scheduled occurrence" class="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold">⚡ Create Next Now</button>
                <button onclick="toggleRecurringRule(${rt.id})" class="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-medium">${isActive ? 'Pause' : 'Resume'}</button>
                <button onclick="openTaskModal(${rt.task_id})" class="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px]">Edit</button>
              </div>
            </div>
          `;
        }).join('');

    const remSectionHeader = remItems.length > 0 ? `
      <div class="flex items-center justify-between pt-3 pb-1.5 border-b border-slate-200 dark:border-slate-700">
        <div>
          <span class="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">⏰ Automated Email Reminders (${remItems.length})</span>
          <div class="text-[10px] text-slate-500">Sends email reminders only — does not create a new task unless Auto-Create is enabled</div>
        </div>
      </div>
    ` : '';

    const remHtml = remItems.map(rm => {
      const hasRec = Number(rm.has_recurring || 0) > 0;
      const freqForQuick = ['daily', 'weekly', 'monthly', 'yearly'].includes((rm.frequency_type || '').toLowerCase())
        ? rm.frequency_type.toLowerCase()
        : 'daily';
      return `
        <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="px-2 py-0.5 rounded bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-semibold text-[10px]">⏰ REMINDER (${(rm.frequency_type || 'daily').toUpperCase()} @ ${formatTime12h(rm.time_of_day)})</span>
              ${hasRec
                ? `<span class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-semibold">✓ Auto-Create Linked</span>`
                : `<span class="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-[10px]">Email reminder only</span>`
              }
            </div>
            <div class="font-bold text-slate-900 dark:text-white mt-1">${escapeHtml(rm.task_title)}</div>
            <div class="text-[11px] text-slate-500">Last sent: ${rm.last_sent_at || 'Pending next trigger'}${rm.assignees ? ` • Team: ${escapeHtml(rm.assignees)}` : ''}</div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            ${!hasRec ? `<button onclick="quickEnableRecurring(${rm.remindable_id}, '${freqForQuick}')" class="px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold">+ Enable Auto-Create (${freqForQuick})</button>` : ''}
            <button onclick="openTaskModal(${rm.remindable_id})" class="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-600 text-xs">Edit</button>
          </div>
        </div>
      `;
    }).join('');

    recListEl.innerHTML = recSectionHeader + recHtml + remSectionHeader + remHtml;
  }

  const logsEl = document.getElementById('cron-logs-list');
  const logs = cs.recentLogs || [];
  if (logs.length === 0) {
    logsEl.innerHTML = `<p class="text-slate-400 py-4 text-center">No cron events logged yet.</p>`;
  } else {
    logsEl.innerHTML = logs.map(l => `
      <div class="p-2 rounded bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex items-start gap-2">
        <span class="text-slate-400 shrink-0">[${l.time.substring(11)}]</span>
        <span class="px-1.5 py-0.2 rounded bg-blue-50 text-blue-700 font-semibold text-[10px] shrink-0">${l.type}</span>
        <span class="text-slate-700 dark:text-slate-300">${l.message}</span>
      </div>
    `).join('');
  }
}

window.triggerManualCron = async function() {
  try {
    const res = await apiFetch('/api/cron/run-now', { method: 'POST', body: JSON.stringify({}) });
    showToast(res.message);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.spawnRecurringTaskNow = async function(recurringId) {
  try {
    const res = await apiFetch(`/api/cron/recurring-tasks/${recurringId}/spawn-now`, { method: 'POST', body: JSON.stringify({}) });
    showToast(res.message);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.toggleRecurringRule = async function(recurringId) {
  try {
    const res = await apiFetch(`/api/cron/recurring-tasks/${recurringId}/toggle`, { method: 'PUT', body: JSON.stringify({}) });
    showToast(res.message);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.quickEnableRecurring = async function(taskId, frequency = 'daily') {
  try {
    const res = await apiFetch('/api/cron/recurring-tasks/quick-enable', {
      method: 'POST',
      body: JSON.stringify({ task_id: taskId, frequency })
    });
    showToast(res.message);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openNotifyModal = function(preselectedIds = null) {
  document.getElementById('notify-modal').classList.remove('hidden');
  document.getElementById('nt-subject').value = '';
  document.getElementById('nt-message').value = '';

  const sel = Array.isArray(preselectedIds) ? preselectedIds : state.meta.users.map(u => Number(u.id));
  document.getElementById('nt-users-checkboxes').innerHTML = state.meta.users.map(u => `
    <label class="flex items-center gap-2 p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
      <input type="checkbox" name="nt_user_ids" value="${u.id}" ${sel.includes(Number(u.id)) ? 'checked' : ''} class="rounded text-blue-600" />
      <span class="truncate">${u.first_name} ${u.last_name}</span>
    </label>
  `).join('');
};

window.closeNotifyModal = function() {
  document.getElementById('notify-modal').classList.add('hidden');
};

// ============================================================================
// TAB 9: SYSTEM CONFIGURATION (Holiday Calendar, Statuses, Priorities, Tags, Roles)
// ============================================================================
let draftHolidayCalendar = null;

window.openHolidaySettingsFromCron = function() {
  switchTab('settings');
  setTimeout(() => {
    document.getElementById('settings-holiday-calendar-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 80);
};

function renderHolidayCalendarSettings() {
  const cfg = draftHolidayCalendar || state.meta?.holidayCalendar || {
    weekly_off_days: [0],
    pause_recurring_tasks: true,
    pause_task_reminders: true,
    pause_recurring_meetings: true,
    holidays: []
  };
  draftHolidayCalendar = JSON.parse(JSON.stringify(cfg));

  document.querySelectorAll('input[name="cal_off_day"]').forEach(cb => {
    cb.checked = (draftHolidayCalendar.weekly_off_days || []).includes(Number(cb.value));
  });
  const pRec = document.getElementById('cal-pause-rec-tasks');
  const pRem = document.getElementById('cal-pause-reminders');
  const pMt = document.getElementById('cal-pause-rec-meetings');
  const pDb = document.getElementById('cal-prevent-double-booking');
  const pBuf = document.getElementById('cal-meeting-buffer');
  if (pRec) pRec.checked = draftHolidayCalendar.pause_recurring_tasks !== false;
  if (pRem) pRem.checked = draftHolidayCalendar.pause_task_reminders !== false;
  if (pMt) pMt.checked = draftHolidayCalendar.pause_recurring_meetings !== false;
  if (pDb) pDb.checked = Boolean(draftHolidayCalendar.prevent_double_booking);
  if (pBuf) pBuf.value = String(Number(draftHolidayCalendar.meeting_buffer_minutes || 0));

  const listEl = document.getElementById('cal-holidays-list');
  if (!listEl) return;
  const hols = (draftHolidayCalendar.holidays || []).sort((a, b) => a.date.localeCompare(b.date));
  if (hols.length === 0) {
    listEl.innerHTML = `<div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 text-slate-400 text-center">No public holidays added yet. Add UAE National Day or click "🇦🇪 + Load UAE Holidays" above.</div>`;
  } else {
    listEl.innerHTML = hols.map((h, idx) => `
      <div class="flex items-center justify-between p-2 rounded-lg bg-purple-50/50 dark:bg-slate-900 border border-purple-200/70 dark:border-slate-700">
        <div class="flex items-center gap-2 min-w-0">
          <span class="px-2 py-0.5 rounded bg-purple-100 dark:bg-purple-900/50 text-purple-800 dark:text-purple-200 font-mono font-bold text-[11px] shrink-0">${h.date}</span>
          <span class="font-semibold text-slate-800 dark:text-slate-200 truncate">🏖 ${escapeHtml(h.name)}</span>
        </div>
        <button type="button" onclick="removePublicHolidayItem(${idx})" class="px-2 py-0.5 rounded text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 font-semibold text-[11px] shrink-0">Remove</button>
      </div>
    `).join('');
  }
}

window.addPublicHolidayItem = function() {
  const startVal = document.getElementById('cal-holiday-start')?.value;
  const endVal = document.getElementById('cal-holiday-end')?.value || startVal;
  const nameVal = (document.getElementById('cal-holiday-name')?.value || '').trim();
  if (!startVal || !nameVal) {
    showToast('Please select a date and enter the holiday name (e.g. UAE National Day).', 'error');
    return;
  }
  if (!draftHolidayCalendar) renderHolidayCalendarSettings();

  const cur = new Date(startVal + 'T12:00:00Z');
  const end = new Date((endVal >= startVal ? endVal : startVal) + 'T12:00:00Z');
  let added = 0;
  for (let i = 0; i < 31 && cur <= end; i++) {
    const dStr = cur.toISOString().substring(0, 10);
    if (!draftHolidayCalendar.holidays.some(h => h.date === dStr)) {
      draftHolidayCalendar.holidays.push({ id: `h_${Date.now()}_${i}`, date: dStr, name: nameVal });
      added++;
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  document.getElementById('cal-holiday-start').value = '';
  document.getElementById('cal-holiday-end').value = '';
  document.getElementById('cal-holiday-name').value = '';
  renderHolidayCalendarSettings();
  showToast(`Added ${added} holiday date(s). Click "Save Calendar Settings" to apply.`);
};

window.removePublicHolidayItem = function(idx) {
  if (!draftHolidayCalendar || !Array.isArray(draftHolidayCalendar.holidays)) return;
  draftHolidayCalendar.holidays.splice(idx, 1);
  renderHolidayCalendarSettings();
};

window.loadUaePublicHolidaysPreset = function() {
  if (!draftHolidayCalendar) renderHolidayCalendarSettings();
  const yr = new Date().getFullYear();
  const uaePresets = [
    { date: `${yr}-12-01`, name: 'UAE Commemoration Day' },
    { date: `${yr}-12-02`, name: 'UAE National Day (Eid Al Etihad)' },
    { date: `${yr}-12-03`, name: 'UAE National Day Holiday' },
    { date: `${yr + 1}-01-01`, name: "New Year's Day" }
  ];
  let added = 0;
  uaePresets.forEach((p, idx) => {
    if (!draftHolidayCalendar.holidays.some(h => h.date === p.date)) {
      draftHolidayCalendar.holidays.push({ id: `uae_${Date.now()}_${idx}`, date: p.date, name: p.name });
      added++;
    }
  });
  renderHolidayCalendarSettings();
  showToast(added > 0 ? `Loaded ${added} UAE holiday date(s). Click "Save Calendar Settings" to apply.` : 'UAE preset holidays are already in your list.');
};

window.saveHolidayCalendarSettings = async function() {
  const btn = document.getElementById('save-holiday-cal-btn');
  if (!draftHolidayCalendar) renderHolidayCalendarSettings();
  const weekly_off_days = Array.from(document.querySelectorAll('input[name="cal_off_day"]:checked')).map(cb => Number(cb.value));
  const payload = {
    weekly_off_days,
    pause_recurring_tasks: Boolean(document.getElementById('cal-pause-rec-tasks')?.checked),
    pause_task_reminders: Boolean(document.getElementById('cal-pause-reminders')?.checked),
    pause_recurring_meetings: Boolean(document.getElementById('cal-pause-rec-meetings')?.checked),
    prevent_double_booking: Boolean(document.getElementById('cal-prevent-double-booking')?.checked),
    meeting_buffer_minutes: Number(document.getElementById('cal-meeting-buffer')?.value || 0),
    holidays: draftHolidayCalendar.holidays || []
  };
  if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
  try {
    const res = await apiFetch('/api/settings/holiday-calendar', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    draftHolidayCalendar = res.config;
    showToast(res.message || 'Company Calendar saved!');
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save Calendar Settings'; }
  }
};

function renderSettingsTab() {
  draftHolidayCalendar = null;
  renderHolidayCalendarSettings();
  const canCreateStatus = userHasAnyPermission('create_statuses');
  const canDeleteStatus = userHasAnyPermission('delete_statuses');
  const canCreatePriority = userHasAnyPermission('create_priorities');
  const canDeletePriority = userHasAnyPermission('delete_priorities');
  const canCreateTag = userHasAnyPermission('create_tags');
  const canDeleteTag = userHasAnyPermission('delete_tags');

  document.getElementById('add-status-form')?.classList.toggle('hidden', !canCreateStatus);
  document.getElementById('add-priority-form')?.classList.toggle('hidden', !canCreatePriority);
  document.getElementById('add-tag-form')?.classList.toggle('hidden', !canCreateTag);

  document.getElementById('settings-statuses-list').innerHTML = state.meta.statuses.map(s => `
    <div class="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
      <div class="flex items-center gap-2">
        <span class="px-2 py-0.5 rounded text-xs font-medium border ${badgeClass(s.color)}">${s.title}</span>
        <span class="text-[11px] text-slate-400">(${s.projects_count || 0}P / ${s.tasks_count || 0}T)</span>
      </div>
      ${canDeleteStatus ? `<button onclick="deleteStatus(${s.id})" class="text-slate-400 hover:text-red-600" title="Delete Status"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>` : ''}
    </div>
  `).join('');

  document.getElementById('settings-priorities-list').innerHTML = state.meta.priorities.map(p => `
    <div class="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
      <div class="flex items-center gap-2">
        <span class="px-2 py-0.5 rounded text-xs font-medium border ${badgeClass(p.color)}">${p.title}</span>
        <span class="text-[11px] text-slate-400">(${p.projects_count || 0}P / ${p.tasks_count || 0}T)</span>
      </div>
      ${canDeletePriority ? `<button onclick="deletePriority(${p.id})" class="text-slate-400 hover:text-red-600" title="Delete Priority"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>` : ''}
    </div>
  `).join('');

  document.getElementById('settings-tags-list').innerHTML = state.meta.tags.map(t => `
    <div class="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
      <span class="font-medium text-slate-800 dark:text-slate-200"># ${t.title}</span>
      ${canDeleteTag ? `<button onclick="deleteTag(${t.id})" class="text-slate-400 hover:text-red-600" title="Delete Tag"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>` : ''}
    </div>
  `).join('') || `<p class="text-slate-400 text-center py-2">No tags created</p>`;

  document.getElementById('settings-roles-grid').innerHTML = state.meta.roles.map(r => `
    <div class="p-4 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between mb-1">
          <span class="font-bold text-sm text-slate-900 dark:text-white">${r.name}</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300">Guard: ${r.guard_name}</span>
        </div>
        <p class="text-xs text-slate-500 mb-3">${(r.permission_ids || []).length} permissions assigned</p>
      </div>
      <button onclick="openRoleModal(${r.id})" class="w-full py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 font-medium hover:bg-slate-100">
        Configure Permissions
      </button>
    </div>
  `).join('');
}

window.deleteStatus = async function(id) {
  if (!confirm('Delete this status?')) return;
  try {
    await apiFetch(`/api/statuses/${id}`, { method: 'DELETE' });
    showToast('Status deleted');
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deletePriority = async function(id) {
  if (!confirm('Delete this priority?')) return;
  try {
    await apiFetch(`/api/priorities/${id}`, { method: 'DELETE' });
    showToast('Priority deleted');
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteTag = async function(id) {
  if (!confirm('Delete this tag?')) return;
  try {
    await apiFetch(`/api/tags/${id}`, { method: 'DELETE' });
    showToast('Tag deleted');
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ============================================================================
// CATEGORIZED ROLE PERMISSIONS MATRIX (Deduplicated, Grouped & Inline Select All)
// ============================================================================
function getPermissionCategoryAndLabel(permName) {
  const name = String(permName || '').toLowerCase();
  if (name === 'access_all_data') {
    return { category: 'System & Global Access', order: 1, label: 'Access All Data (Company-Wide)' };
  }

  // Extract action prefix (manage_, create_, edit_, delete_)
  let action = '';
  let subject = name;
  const m = name.match(/^(manage|create|edit|delete|view)_(.+)$/);
  if (m) {
    action = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    subject = m[2];
  }

  const prettySubject = subject
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());

  const label = action ? `${action} ${prettySubject}` : prettySubject;

  const rules = [
    { match: ['project', 'milestone', 'media'], category: 'Projects & Milestones', order: 2 },
    { match: ['task'], category: 'Tasks & Subtasks', order: 3 },
    { match: ['meeting'], category: 'Meetings & Agendas', order: 4 },
    { match: ['user', 'role'], category: 'Team, Users & Roles', order: 5 },
    { match: ['client'], category: 'Clients', order: 6 },
    { match: ['workspace'], category: 'Workspaces', order: 7 },
    { match: ['status', 'priorit', 'tag'], category: 'Statuses, Priorities & Tags', order: 8 },
    { match: ['leave', 'allowance', 'deduction', 'payslip', 'candidate', 'interview'], category: 'HR, Leaves & Payroll', order: 9 },
    { match: ['activity', 'notification', 'email', 'announcement'], category: 'Audit Log, Notifications & Emails', order: 10 },
    { match: ['contract', 'estimate', 'invoice', 'expense', 'payment', 'item', 'tax', 'unit'], category: 'Finance, Contracts & Billing', order: 11 }
  ];

  for (const r of rules) {
    if (r.match.some(k => subject.includes(k))) {
      return { category: r.category, order: r.order, label };
    }
  }
  return { category: 'Other Modules & Tools', order: 12, label };
}

function updateRolePermCounts() {
  const allBoxes = Array.from(document.querySelectorAll('input[name="role_perm_ids"]'));
  const checkedCount = allBoxes.filter(b => b.checked).length;
  const totalBadge = document.getElementById('role-perm-selected-count');
  if (totalBadge) totalBadge.textContent = `${checkedCount} / ${allBoxes.length} selected`;

  document.querySelectorAll('.perm-category-card').forEach(card => {
    const boxes = Array.from(card.querySelectorAll('input[name="role_perm_ids"]'));
    const c = boxes.filter(b => b.checked).length;
    const badge = card.querySelector('.perm-cat-count');
    if (badge) badge.textContent = `${c}/${boxes.length}`;
    const btn = card.querySelector('.perm-cat-toggle-btn');
    if (btn) btn.textContent = c === boxes.length && boxes.length > 0 ? 'Deselect All' : 'Select All';
  });
}

window.openRoleModal = function(roleId = null) {
  document.getElementById('role-modal').classList.remove('hidden');
  const r = roleId ? state.meta.roles.find(x => Number(x.id) === Number(roleId)) : null;
  document.getElementById('role-modal-title').textContent = r ? `Edit Role: ${r.name}` : 'Create New Role';
  document.getElementById('role-id').value = r ? r.id : '';
  document.getElementById('role-name').value = r ? r.name : '';
  const searchEl = document.getElementById('role-perm-search');
  if (searchEl) searchEl.value = '';

  const assigned = new Set((r ? (r.permission_ids || []) : []).map(Number));

  // Deduplicate by permission name (prefer web guard)
  const uniquePermsMap = new Map();
  (state.meta.permissions || []).forEach(p => {
    if (!uniquePermsMap.has(p.name) || p.guard_name === 'web') {
      uniquePermsMap.set(p.name, p);
    }
  });
  const uniquePerms = Array.from(uniquePermsMap.values());

  // Group into clean categories
  const groupsMap = new Map();
  uniquePerms.forEach(p => {
    const info = getPermissionCategoryAndLabel(p.name);
    if (!groupsMap.has(info.category)) {
      groupsMap.set(info.category, { category: info.category, order: info.order, items: [] });
    }
    groupsMap.get(info.category).items.push({ ...p, displayLabel: info.label });
  });

  const sortedGroups = Array.from(groupsMap.values()).sort((a, b) => a.order - b.order);

  document.getElementById('role-permissions-checkboxes').innerHTML = sortedGroups.map((grp, idx) => {
    const catKey = `perm-cat-${idx}`;
    const itemsHtml = grp.items.map(p => {
      const isChecked = assigned.has(Number(p.id));
      return `
        <label data-perm-search="${(p.name + ' ' + p.displayLabel + ' ' + grp.category).toLowerCase()}"
          class="perm-item-row flex items-center gap-2 px-2.5 py-2 rounded-lg bg-white dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 hover:border-blue-400 cursor-pointer transition">
          <input type="checkbox" name="role_perm_ids" value="${p.id}" ${isChecked ? 'checked' : ''}
            onchange="updateRolePermCounts()" class="rounded text-blue-600 shrink-0" />
          <span class="text-[11px] font-medium text-slate-700 dark:text-slate-200 leading-tight truncate" title="${p.name}">${p.displayLabel}</span>
        </label>
      `;
    }).join('');

    return `
      <div class="perm-category-card rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-900/50 overflow-hidden" data-cat-id="${catKey}">
        <div class="px-3.5 py-2.5 bg-slate-100/80 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="font-bold text-slate-800 dark:text-white text-xs">${grp.category}</span>
            <span class="perm-cat-count px-1.5 py-0.5 rounded bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 text-[10px] font-bold text-slate-600 dark:text-slate-300">0/${grp.items.length}</span>
          </div>
          <button type="button" onclick="toggleCategoryRolePermissions('${catKey}')"
            class="perm-cat-toggle-btn px-2.5 py-1 rounded-md bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 text-[11px] font-semibold text-blue-600 dark:text-blue-300 hover:bg-blue-50 transition">
            Select All
          </button>
        </div>
        <div class="p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          ${itemsHtml}
        </div>
      </div>
    `;
  }).join('');

  updateRolePermCounts();
};

window.toggleCategoryRolePermissions = function(catKey) {
  const card = document.querySelector(`.perm-category-card[data-cat-id="${catKey}"]`);
  if (!card) return;
  const boxes = Array.from(card.querySelectorAll('input[name="role_perm_ids"]'));
  const allChecked = boxes.every(b => b.checked);
  boxes.forEach(b => { b.checked = !allChecked; });
  updateRolePermCounts();
};

window.setAllRolePermissions = function(checked) {
  document.querySelectorAll('input[name="role_perm_ids"]').forEach(b => { b.checked = Boolean(checked); });
  updateRolePermCounts();
};

window.filterRolePermissions = function(query) {
  const q = String(query || '').trim().toLowerCase();
  document.querySelectorAll('.perm-category-card').forEach(card => {
    let anyVisible = false;
    card.querySelectorAll('.perm-item-row').forEach(row => {
      const hay = row.dataset.permSearch || '';
      const match = !q || hay.includes(q);
      row.classList.toggle('hidden', !match);
      if (match) anyVisible = true;
    });
    card.classList.toggle('hidden', !anyVisible);
  });
};

window.closeRoleModal = function() {
  document.getElementById('role-modal').classList.add('hidden');
};

window.toggleAllRolePermissions = function() {
  const boxes = Array.from(document.querySelectorAll('input[name="role_perm_ids"]'));
  const allChecked = boxes.every(b => b.checked);
  boxes.forEach(b => { b.checked = !allChecked; });
  updateRolePermCounts();
};

// ============================================================================
// TAB 10: AUDIT LOG & LEAVES
// ============================================================================
function renderActivityAndLeavesTab() {
  const ov = state.overview;
  if (!ov) return;

  const actList = document.getElementById('full-activity-list');
  if (!ov.recentActivity || ov.recentActivity.length === 0) {
    actList.innerHTML = `<p class="text-xs text-slate-400 py-4 text-center">No activity logs recorded.</p>`;
  } else {
    actList.innerHTML = ov.recentActivity.map(a => `
      <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex items-start justify-between gap-3">
        <div>
          <p class="text-xs font-medium text-slate-800 dark:text-slate-200">${a.message || `${a.actor_name || 'User'} ${a.activity} ${a.type}`}</p>
          <span class="text-[11px] text-slate-400">${a.workspace_title || 'Global'} • ${a.created_at || ''}</span>
        </div>
        <span class="px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-[10px] font-semibold uppercase">${a.activity || 'log'}</span>
      </div>
    `).join('');
  }

  const leavesContainer = document.getElementById('leaves-list-container');
  const leaves = ov.leaveRequests || [];
  if (leaves.length === 0) {
    leavesContainer.innerHTML = `<p class="text-xs text-slate-400 py-6 text-center">No pending or recent leave requests.</p>`;
  } else {
    leavesContainer.innerHTML = leaves.map(lr => `
      <div class="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex items-center justify-between">
        <div>
          <div class="font-bold text-slate-900 dark:text-white">${lr.user_name || 'Employee'}</div>
          <div class="text-[11px] text-slate-500">${formatDate(lr.from_date)} to ${formatDate(lr.to_date)} • ${lr.reason || ''}</div>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-200 dark:bg-slate-700">${lr.status}</span>
          <button onclick="updateLeaveStatus(${lr.id}, 'approved')" class="px-2 py-1 rounded bg-emerald-600 text-white text-[11px]">Approve</button>
          <button onclick="updateLeaveStatus(${lr.id}, 'rejected')" class="px-2 py-1 rounded bg-red-600 text-white text-[11px]">Reject</button>
        </div>
      </div>
    `).join('');
  }
}

window.toggleTodo = async function(id) {
  try {
    await apiFetch(`/api/todos/${id}/toggle`, { method: 'PUT' });
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteTodo = async function(id) {
  try {
    await apiFetch(`/api/todos/${id}`, { method: 'DELETE' });
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.updateLeaveStatus = async function(id, status) {
  try {
    await apiFetch(`/api/leaves/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) });
    showToast(`Leave request ${status}`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ============================================================================
// PROJECT DETAILED VIEW MODAL (Inline Task Create/Assign + Comments/@Tag + Timeline)
// ============================================================================
const selectedProjDetailMentions = new Set();

window.openProjectDetailModal = async function(projectId) {
  selectedProjDetailMentions.clear();
  const p = state.projects.find(x => Number(x.id) === Number(projectId));
  if (!p) return;

  const modal = document.getElementById('project-detail-modal');
  modal.classList.remove('hidden');

  document.getElementById('detail-proj-title').textContent = `${p.title} (#${p.id})`;
  document.getElementById('detail-proj-meta').textContent =
    `Workspace: ${p.workspace_title || '—'} • Priority: ${p.priority_title || 'Normal'} • Start: ${formatDate(p.start_date)} • End: ${formatDate(p.end_date)}`;
  document.getElementById('detail-proj-desc').textContent = stripHtml(p.description) || 'No project description provided.';

  // Project Quick Status Switcher
  const projStatusSel = document.getElementById('detail-proj-status-select');
  projStatusSel.innerHTML = state.meta.statuses.map(s =>
    `<option value="${s.id}" ${Number(s.id) === Number(p.status_id) ? 'selected' : ''}>${s.title}</option>`
  ).join('');
  projStatusSel.onchange = async () => {
    await quickUpdateProjectStatus(p.id, projStatusSel.value);
    await openProjectDetailModal(p.id);
  };

  document.getElementById('detail-add-task-btn').onclick = () => {
    closeProjectDetailModal();
    openTaskModal(null, p.id);
  };
  document.getElementById('detail-edit-proj-btn').onclick = () => {
    closeProjectDetailModal();
    openProjectModal(p.id);
  };

  // Populate Inline Task Creation Form inside Project View
  document.getElementById('pit-project-id').value = p.id;
  document.getElementById('pit-title').value = '';
  document.getElementById('pit-due-date').value = new Date().toISOString().substring(0, 10);
  document.getElementById('pit-status').innerHTML = state.meta.statuses.map(s =>
    `<option value="${s.id}">${s.title}</option>`
  ).join('');
  document.getElementById('pit-priority').innerHTML = `<option value="0">Normal Priority</option>` +
    state.meta.priorities.map(pr => `<option value="${pr.id}">${pr.title}</option>`).join('');

  const defaultProjUsers = p.user_ids || [];
  document.getElementById('pit-users-checkboxes').innerHTML = state.meta.users.map(u => `
    <label class="flex items-center gap-1.5 px-2 py-1 rounded bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 cursor-pointer text-[11px]">
      <input type="checkbox" name="pit_user_ids" value="${u.id}" ${defaultProjUsers.includes(Number(u.id)) ? 'checked' : ''} class="rounded text-blue-600" />
      <span>${u.first_name}</span>
    </label>
  `).join('');

  // Render Project Tasks Table
  const projTasks = state.tasks.filter(t => Number(t.project_id) === Number(p.id));
  const tbody = document.getElementById('detail-proj-tasks-tbody');
  if (projTasks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-6 text-center text-slate-400">No tasks in this project yet. Use the quick form above to create and assign a task!</td></tr>`;
  } else {
    tbody.innerHTML = projTasks.map(t => {
      const statusOpts = state.meta.statuses.map(s =>
        `<option value="${s.id}" ${Number(s.id) === Number(t.status_id) ? 'selected' : ''}>${s.title}</option>`
      ).join('');
      const pctVal = Number(t.completion_percentage || (String(t.status_title || '').toLowerCase().includes('complete') ? 100 : 0));
      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40">
          <td class="py-2.5 px-3">
            <button onclick="closeProjectDetailModal(); openDiscussionModal('task', ${t.id})" class="font-bold text-slate-900 dark:text-white hover:text-blue-600 text-left">
              ${t.parent_id ? `<span class="text-[10px] text-slate-400 font-normal">↳ Subtask:</span> ` : ''}${t.title}
            </button>
            ${Number(t.subtasks_count) > 0 ? `<span class="ml-1.5 px-1.5 py-0.2 rounded bg-blue-50 text-blue-700 text-[10px] font-semibold">${t.completed_subtasks_count || 0}/${t.subtasks_count} Subtasks</span>` : ''}
          </td>
          <td class="py-2.5 px-3">${formatTimeSlotBadge(t.start_time, t.end_time)}</td>
          <td class="py-2.5 px-3 text-slate-600 dark:text-slate-300">${(t.users || []).map(u => u.first_name).join(', ') || 'Unassigned'}</td>
          <td class="py-2.5 px-3">
            <select onchange="quickUpdateTaskStatus(${t.id}, this.value).then(() => openProjectDetailModal(${p.id}))"
              class="px-2 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-[11px] font-medium">
              ${statusOpts}
            </select>
          </td>
          <td class="py-2.5 px-3">
            ${buildCompletionPercentSelect(t.id, pctVal, `.then(() => openProjectDetailModal(${p.id}))`)}
          </td>
          <td class="py-2.5 px-3"><span class="px-2 py-0.5 rounded text-[10px] border ${badgeClass(t.priority_color)}">${t.priority_title || 'Normal'}</span></td>
          <td class="py-2.5 px-3 font-mono">${formatDate(t.due_date)}</td>
          <td class="py-2.5 px-3 text-right">
            <button onclick="closeProjectDetailModal(); openDiscussionModal('task', ${t.id})"
              class="px-2.5 py-1 rounded bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200 text-[11px] font-semibold">
              View Task (${t.comments_count || 0}💬)
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }

  // Render Project @Tagging Pills
  renderProjectDetailTagPills();

  // Fetch Project Timeline & Comments
  try {
    const details = await apiFetch(`/api/projects/${p.id}/details`);
    const tlContainer = document.getElementById('detail-proj-timeline');
    if (!details.timelines || details.timelines.length === 0) {
      tlContainer.innerHTML = `<p class="text-slate-400 py-4 text-center">No status changes recorded yet.</p>`;
    } else {
      tlContainer.innerHTML = details.timelines.map(tl => `
        <div class="p-3 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-between">
          <div>
            <span class="text-slate-500">Status changed from</span>
            <strong class="mx-1 text-slate-700 dark:text-slate-300">${tl.previous_status || '-'}</strong>
            <span class="text-slate-500">to</span>
            <strong class="ml-1 px-2 py-0.5 rounded text-[11px] border ${badgeClass(tl.new_color)}">${tl.status}</strong>
          </div>
          <span class="text-slate-400 font-mono text-[10px]">${String(tl.changed_at || tl.created_at || '').substring(0, 16)}</span>
        </div>
      `).join('');
    }

    const cListEl = document.getElementById('detail-proj-comments-list');
    const comments = details.comments || [];
    if (comments.length === 0) {
      cListEl.innerHTML = `<p class="text-center py-6 text-slate-400">No project comments yet. Tag a team member below to start a discussion.</p>`;
    } else {
      cListEl.innerHTML = comments.map(c => {
        const text = stripHtml(c.content).replace(/(@\w+)/g, '<strong class="text-blue-600 dark:text-blue-400">$1</strong>');
        const canDel = state.user?.isAdminOrHasAllDataAccess || Number(c.commenter_id) === Number(state.user?.id);
        return `
          <div class="p-3 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
            <div class="flex items-center justify-between mb-1">
              <span class="font-bold text-slate-900 dark:text-white">${c.author_name || 'Team Member'}</span>
              <div class="flex items-center gap-2">
                <span class="text-[10px] font-mono text-slate-400">${String(c.created_at || '').substring(0, 16)}</span>
                ${canDel ? `<button onclick="deleteProjDetailComment(${c.id}, ${p.id})" class="text-slate-400 hover:text-red-600 text-[10px]">Delete</button>` : ''}
              </div>
            </div>
            <p class="text-slate-700 dark:text-slate-200 leading-relaxed whitespace-pre-line">${text}</p>
          </div>
        `;
      }).join('');
    }
  } catch (e) {}
};

function renderProjectDetailTagPills() {
  const container = document.getElementById('detail-proj-tag-pills');
  if (!container) return;
  container.innerHTML = state.meta.users.map(u => {
    const isTagged = selectedProjDetailMentions.has(Number(u.id));
    return `
      <button type="button" onclick="toggleProjDetailMention(${u.id}, '${u.first_name}')"
        class="px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${
          isTagged
            ? 'bg-blue-600 text-white border-blue-600'
            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-blue-400'
        }">
        @${u.first_name} ${u.last_name || ''}
      </button>
    `;
  }).join('');
}

window.toggleProjDetailMention = function(userId, firstName) {
  const uid = Number(userId);
  const textarea = document.getElementById('detail-proj-comment-input');
  if (selectedProjDetailMentions.has(uid)) {
    selectedProjDetailMentions.delete(uid);
  } else {
    selectedProjDetailMentions.add(uid);
    if (!textarea.value.includes(`@${firstName}`)) {
      textarea.value = `${textarea.value.trim()} @${firstName} `.trimStart();
    }
    textarea.focus();
  }
  renderProjectDetailTagPills();
};

window.deleteProjDetailComment = async function(commentId, projectId) {
  try {
    await apiFetch(`/api/comments/${commentId}`, { method: 'DELETE' });
    await loadAllData();
    await openProjectDetailModal(projectId);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.closeProjectDetailModal = function() {
  document.getElementById('project-detail-modal').classList.add('hidden');
};

// ============================================================================
// CSV EXPORTS
// ============================================================================
function downloadCSV(filename, rows) {
  const csvContent = rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
}

window.exportProjectsCSV = function() {
  const rows = [['ID', 'Title', 'Workspace', 'Status', 'Priority', 'Tasks Count', 'Completed Tasks', 'Start Date', 'End Date', 'Budget']];
  getFilteredProjects().forEach(p => {
    rows.push([p.id, p.title, p.workspace_title, p.status_title, p.priority_title, p.tasks_count, p.completed_tasks_count, formatDate(p.start_date), formatDate(p.end_date), p.budget || '']);
  });
  downloadCSV('ceo-projects-report.csv', rows);
};

window.exportTasksCSV = function() {
  const rows = [['ID', 'Title', 'Project', 'Workspace', 'Time Slot', 'Status', 'Priority', 'Assignees', 'Completion %', 'Due Date']];
  getFilteredTasks().forEach(t => {
    const slot = t.start_time && t.end_time ? `${t.start_time}-${t.end_time}` : '';
    rows.push([t.id, t.title, t.project_title, t.workspace_title, slot, t.status_title, t.priority_title, (t.users || []).map(u => `${u.first_name} ${u.last_name}`).join('; '), t.completion_percentage || 0, formatDate(t.due_date)]);
  });
  downloadCSV('ceo-tasks-report.csv', rows);
};

// ============================================================================
// CRUD MODALS (Project, Task, User, Workspace — CEO Pill Selectors & Presets)
// ============================================================================
function renderStatusPills(containerId, hiddenInputId) {
  const currentVal = Number(document.getElementById(hiddenInputId).value);
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = state.meta.statuses.map(s => {
    const active = Number(s.id) === currentVal;
    return `
      <button type="button" onclick="selectModalPill('${containerId}', '${hiddenInputId}', ${s.id}, 'status')"
        class="px-3 py-1.5 rounded-lg text-xs font-semibold border transition flex items-center gap-1.5 ${
          active
            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
            : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-400'
        }">
        ${active ? '<span>✓</span>' : ''}
        <span>${s.title}</span>
      </button>
    `;
  }).join('');
}

function renderPriorityPills(containerId, hiddenInputId) {
  const currentVal = Number(document.getElementById(hiddenInputId).value || 0);
  const container = document.getElementById(containerId);
  if (!container) return;
  const allPriorities = [{ id: 0, title: 'Normal', color: 'secondary' }, ...state.meta.priorities];
  container.innerHTML = allPriorities.map(p => {
    const active = Number(p.id) === currentVal;
    return `
      <button type="button" onclick="selectModalPill('${containerId}', '${hiddenInputId}', ${p.id}, 'priority')"
        class="px-3 py-1.5 rounded-lg text-xs font-semibold border transition flex items-center gap-1.5 ${
          active
            ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-600 shadow-xs'
            : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-400'
        }">
        ${active ? '<span>✓</span>' : ''}
        <span>${p.title}</span>
      </button>
    `;
  }).join('');
}

window.selectModalPill = function(containerId, hiddenInputId, val, kind) {
  document.getElementById(hiddenInputId).value = String(val);
  if (kind === 'status') renderStatusPills(containerId, hiddenInputId);
  else renderPriorityPills(containerId, hiddenInputId);
};

function renderAvatarChipCheckboxes(containerId, inputName, selectedIds = []) {
  const container = document.getElementById(containerId);
  if (!container) return;

  // Sleek compact searchable list style for Meeting Attendees & Task Assignees Pickers
  if (containerId === 'mt-users-checkboxes' || containerId === 'task-users-checkboxes') {
    const isTask = containerId === 'task-users-checkboxes';
    const searchInputId = isTask ? 'task-assignee-search' : 'mt-attendee-search';
    const badgeId = isTask ? 'task-selected-count-badge' : 'mt-selected-count-badge';
    const searchVal = (document.getElementById(searchInputId)?.value || '').trim().toLowerCase();
    const activeCls = isTask
      ? 'bg-blue-50/90 dark:bg-blue-950/40 text-blue-950 dark:text-blue-100 border-blue-400 dark:border-blue-700 shadow-2xs'
      : 'bg-emerald-50/90 dark:bg-emerald-950/40 text-emerald-950 dark:text-emerald-100 border-emerald-400 dark:border-emerald-700 shadow-2xs';
    const avatarActiveCls = isTask ? 'bg-blue-600 text-white' : 'bg-emerald-600 text-white';
    const hoverBorderCls = isTask ? 'hover:border-blue-300' : 'hover:border-emerald-300';

    container.innerHTML = state.meta.users.map(u => {
      const isChecked = selectedIds.includes(Number(u.id));
      const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim();
      const initials = ((u.first_name?.[0] || '') + (u.last_name?.[0] || '')).toUpperCase();
      const matchesSearch = !searchVal || fullName.toLowerCase().includes(searchVal) || String(u.email || '').toLowerCase().includes(searchVal);
      return `
        <label data-picker-user-name="${escapeHtml(fullName.toLowerCase())}"
          onclick="setTimeout(() => refreshAvatarChipStyles('${containerId}', '${inputName}'), 10)"
          class="${matchesSearch ? '' : 'hidden '}cursor-pointer flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl border text-xs transition select-none ${
            isChecked
              ? activeCls
              : `bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 ${hoverBorderCls}`
          }">
          <input type="checkbox" name="${inputName}" value="${u.id}" ${isChecked ? 'checked' : ''} class="hidden" />
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-6 h-6 rounded-full shrink-0 ${isChecked ? avatarActiveCls : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'} flex items-center justify-center text-[10px] font-bold">
              ${initials}
            </span>
            <div class="min-w-0">
              <div class="font-semibold truncate leading-tight">${escapeHtml(fullName)}</div>
              ${u.email ? `<div class="text-[10px] text-slate-400 truncate">${escapeHtml(u.email)}</div>` : ''}
            </div>
          </div>
          <span class="w-5 h-5 rounded-full shrink-0 flex items-center justify-center text-[10px] font-bold ${
            isChecked ? avatarActiveCls : 'border border-slate-300 dark:border-slate-600 text-transparent'
          }">✓</span>
        </label>
      `;
    }).join('');

    const badge = document.getElementById(badgeId);
    if (badge) {
      badge.textContent = `${selectedIds.length} / ${state.meta.users.length} selected`;
    }
    return;
  }

  container.innerHTML = state.meta.users.map(u => {
    const isChecked = selectedIds.includes(Number(u.id));
    const initials = ((u.first_name?.[0] || '') + (u.last_name?.[0] || '')).toUpperCase();
    return `
      <label onclick="setTimeout(() => refreshAvatarChipStyles('${containerId}', '${inputName}'), 10)"
        class="avatar-chip-label cursor-pointer inline-flex items-center gap-2 px-3 py-1.5 rounded-full border text-xs font-semibold transition select-none ${
          isChecked
            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-blue-400'
        }">
        <input type="checkbox" name="${inputName}" value="${u.id}" ${isChecked ? 'checked' : ''} class="hidden" />
        <span class="w-5 h-5 rounded-full ${isChecked ? 'bg-white/20 text-white' : 'bg-blue-100 dark:bg-slate-700 text-blue-700 dark:text-blue-300'} flex items-center justify-center text-[10px] font-bold">
          ${initials}
        </span>
        <span>${u.first_name} ${u.last_name || ''}</span>
        ${isChecked ? '<span class="text-[11px]">✓</span>' : ''}
      </label>
    `;
  }).join('');
}

window.filterMeetingAttendees = function(query) {
  const q = String(query || '').trim().toLowerCase();
  document.querySelectorAll('#mt-users-checkboxes label[data-picker-user-name]').forEach(el => {
    const name = el.getAttribute('data-picker-user-name') || '';
    const text = (el.textContent || '').toLowerCase();
    el.classList.toggle('hidden', Boolean(q) && !name.includes(q) && !text.includes(q));
  });
};

window.filterTaskAssignees = function(query) {
  const q = String(query || '').trim().toLowerCase();
  document.querySelectorAll('#task-users-checkboxes label[data-picker-user-name]').forEach(el => {
    const name = el.getAttribute('data-picker-user-name') || '';
    const text = (el.textContent || '').toLowerCase();
    el.classList.toggle('hidden', Boolean(q) && !name.includes(q) && !text.includes(q));
  });
};

window.selectAllTaskUsers = function(selectAll = true) {
  renderAvatarChipCheckboxes('task-users-checkboxes', 'task_user_ids', selectAll ? state.meta.users.map(u => Number(u.id)) : []);
};

window.refreshAvatarChipStyles = function(containerId, inputName) {
  const checkedIds = Array.from(document.querySelectorAll(`input[name="${inputName}"]:checked`)).map(cb => Number(cb.value));
  renderAvatarChipCheckboxes(containerId, inputName, checkedIds);
  if (containerId === 'mt-users-checkboxes' && typeof applyMeetingAvailabilityBadges === 'function') {
    applyMeetingAvailabilityBadges();
  }
};

// ============================================================================
// LIVE FREE / BUSY BADGES & DOUBLE-BOOKING CONFLICT CHECK INSIDE + MEETING
// ============================================================================
const mtModalAvailCache = {};

window.refreshMeetingModalAvailability = async function(force = false) {
  const dateVal = document.getElementById('mt-date')?.value;
  if (!dateVal) return;
  try {
    if (!force && mtModalAvailCache[dateVal] && (Date.now() - mtModalAvailCache[dateVal].ts) < 20000) {
      applyMeetingAvailabilityBadges();
      return;
    }
    const res = await apiFetch(`/api/schedule/availability?date=${encodeURIComponent(dateVal)}`);
    mtModalAvailCache[dateVal] = { ts: Date.now(), data: res };
    applyMeetingAvailabilityBadges();
  } catch { /* ignore */ }
};

window.applyMeetingAvailabilityBadges = function() {
  const dateVal = document.getElementById('mt-date')?.value;
  const startVal = document.getElementById('mt-start-time')?.value;
  const endVal = document.getElementById('mt-end-time')?.value;
  const editId = Number(document.getElementById('mt-edit-id')?.value || 0);
  const banner = document.getElementById('meeting-conflict-banner');
  const cached = dateVal ? mtModalAvailCache[dateVal]?.data : null;
  if (!cached || !startVal || !endVal) {
    if (banner) banner.classList.add('hidden');
    return;
  }

  const toMins = (hhmm) => {
    const [h, m] = String(hhmm || '00:00').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const buffer = Number(cached.meetingBufferMinutes || state.meta?.holidayCalendar?.meeting_buffer_minutes || 0);
  const reqStart = toMins(startVal) - buffer;
  const reqEnd = toMins(endVal) + buffer;
  const strictLock = Boolean(cached.preventDoubleBooking || state.meta?.holidayCalendar?.prevent_double_booking);

  const busyMap = {};
  (cached.schedule || []).forEach(member => {
    const hits = (member.blocks || []).filter(b => {
      if (b.type === 'meeting' && editId && Number(b.id) === editId) return false;
      // The buffer applies between bookings, not around breaks (same rule as the server)
      if (b.type === 'break') return toMins(b.start_time) < toMins(endVal) && toMins(b.end_time) > toMins(startVal);
      return toMins(b.start_time) < reqEnd && toMins(b.end_time) > reqStart;
    }).sort((a, b) => (a.type === 'break') - (b.type === 'break'));
    busyMap[Number(member.user_id)] = { name: member.name, hits };
  });

  const selectedConflicts = [];
  document.querySelectorAll('#mt-users-checkboxes label[data-picker-user-name]').forEach(lbl => {
    const cb = lbl.querySelector('input[name="mt_user_ids"]');
    if (!cb) return;
    const uid = Number(cb.value);
    const info = busyMap[uid];
    let pill = lbl.querySelector('.mt-avail-pill');
    if (!pill) {
      pill = document.createElement('span');
      pill.className = 'mt-avail-pill text-[9px] font-bold px-1.5 py-0.5 rounded-full shrink-0';
      const checkCircle = lbl.lastElementChild;
      lbl.insertBefore(pill, checkCircle);
    }
    if (info && info.hits.length > 0) {
      const first = info.hits[0];
      const onBreak = first.type === 'break';
      pill.textContent = `${onBreak ? '☕ Break' : 'Busy'} ${formatTime12h(first.start_time)}`;
      pill.title = info.hits.map(h => `${h.title} (${formatTime12h(h.start_time)}–${formatTime12h(h.end_time)})`).join('\n');
      pill.className = 'mt-avail-pill text-[9px] font-bold px-1.5 py-0.5 rounded-full shrink-0 ' + (onBreak
        ? 'bg-amber-100 text-amber-800 border border-amber-200'
        : 'bg-red-100 text-red-700 border border-red-200');
      if (cb.checked) {
        selectedConflicts.push({ name: info.name, first });
      }
    } else {
      pill.textContent = 'Free';
      pill.title = 'Available during this time slot';
      pill.className = 'mt-avail-pill text-[9px] font-bold px-1.5 py-0.5 rounded-full shrink-0 bg-emerald-100 text-emerald-700 border border-emerald-200';
    }
  });

  if (!banner) return;
  if (selectedConflicts.length === 0) {
    banner.classList.add('hidden');
    return;
  }

  const conflictListHtml = selectedConflicts.slice(0, 4).map(c =>
    `<span class="inline-block px-1.5 py-0.5 rounded bg-white/80 dark:bg-slate-800 border border-red-200 dark:border-red-800 text-[10px] font-semibold"><strong>${escapeHtml(c.name)}</strong>: ${c.first.type === 'break' ? '☕ ' : ''}${escapeHtml(c.first.title)} (${formatTime12h(c.first.start_time)}–${formatTime12h(c.first.end_time)})</span>`
  ).join(' ');

  if (strictLock) {
    banner.className = 'p-2.5 rounded-lg border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200 text-[11px] space-y-1.5';
    banner.innerHTML = `
      <div class="font-bold flex items-center justify-between gap-2">
        <span>🛡️ Conflict Lock ON: ${selectedConflicts.length} selected attendee(s) booked or on break</span>
        <button type="button" onclick="suggestCommonFreeMeetingSlot()" class="px-2 py-0.5 rounded bg-blue-600 text-white text-[10px] font-bold">✨ Find Free Slot</button>
      </div>
      <div class="flex flex-wrap gap-1">${conflictListHtml}</div>
      ${state.user?.isStrictAdmin ? `
        <label class="flex items-center gap-1.5 pt-1 text-[10px] font-semibold text-red-700 dark:text-red-300 cursor-pointer">
          <input type="checkbox" id="mt-conflict-override" class="rounded text-red-600" />
          <span>Admin Override: Allow double-booking anyway</span>
        </label>
      ` : ''}
    `;
  } else {
    banner.className = 'p-2.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 text-[11px] space-y-1.5';
    banner.innerHTML = `
      <div class="font-bold flex items-center justify-between gap-2">
        <span>⚠️ Heads up: ${selectedConflicts.length} attendee(s) busy or on break (Flexible Mode — overlapping allowed)</span>
        <button type="button" onclick="suggestCommonFreeMeetingSlot()" class="px-2 py-0.5 rounded bg-blue-600 text-white text-[10px] font-bold">✨ Find Free Slot</button>
      </div>
      <div class="flex flex-wrap gap-1">${conflictListHtml}</div>
    `;
  }
  banner.classList.remove('hidden');
};

window.suggestCommonFreeMeetingSlot = async function() {
  const user_ids = Array.from(document.querySelectorAll('input[name="mt_user_ids"]:checked')).map(cb => Number(cb.value));
  if (user_ids.length === 0) {
    showToast('Select at least one attendee first.', 'error');
    return;
  }
  const dateVal = document.getElementById('mt-date')?.value || localDateStr(new Date());
  const st = document.getElementById('mt-start-time')?.value || '10:00';
  const en = document.getElementById('mt-end-time')?.value || '11:00';
  const [sh, sm] = st.split(':').map(Number);
  const [eh, em] = en.split(':').map(Number);
  const dur = Math.max(30, ((eh * 60 + em) - (sh * 60 + sm)) || 60);
  const exclude_meeting_id = Number(document.getElementById('mt-edit-id')?.value || 0) || null;

  const btn = document.getElementById('mt-suggest-slot-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Scanning...'; }
  try {
    const res = await apiFetch('/api/schedule/suggest-slot', {
      method: 'POST',
      body: JSON.stringify({ date: dateVal, duration_minutes: dur, user_ids, exclude_meeting_id })
    });
    if (res.found) {
      document.getElementById('mt-date').value = res.date;
      document.getElementById('mt-start-time').value = res.start_time;
      document.getElementById('mt-end-time').value = res.end_time;
      showToast(res.message);
      delete mtModalAvailCache[res.date];
      updateMeetingNextSlotPreview();
    } else {
      showToast(res.message || 'No common free slot found.', 'error');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✨ Suggest Free Slot'; }
  }
};

window.selectAllProjUsers = function() {
  const allIds = state.meta.users.map(u => Number(u.id));
  renderAvatarChipCheckboxes('proj-users-checkboxes', 'proj_user_ids', allIds);
};

window.setProjDatePreset = function(days) {
  const start = new Date();
  const end = new Date();
  end.setDate(start.getDate() + Number(days));
  document.getElementById('proj-start-date').value = start.toISOString().substring(0, 10);
  document.getElementById('proj-end-date').value = end.toISOString().substring(0, 10);
};

window.setTaskTimePreset = function(startTime, endTime) {
  document.getElementById('task-start-time').value = startTime;
  document.getElementById('task-end-time').value = endTime;
};

window.openProjectModal = function(projectId = null) {
  document.getElementById('project-modal').classList.remove('hidden');

  document.getElementById('proj-workspace').innerHTML = state.meta.workspaces.map(w =>
    `<option value="${w.id}">${w.title}</option>`
  ).join('');

  const todayStr = new Date().toISOString().substring(0, 10);
  const p = projectId ? state.projects.find(x => Number(x.id) === Number(projectId)) : null;
  document.getElementById('project-modal-title').textContent = p ? `Edit Project #${p.id}` : 'Create New Project';
  document.getElementById('proj-id').value = p ? p.id : '';
  document.getElementById('proj-title').value = p ? p.title : '';
  document.getElementById('proj-workspace').value = p
    ? p.workspace_id
    : (state.selectedWorkspace !== 'all' ? state.selectedWorkspace : (state.user?.default_workspace_id || state.meta.workspaces[0]?.id || 5));

  const initialStatus = p && p.status_id ? p.status_id : (state.meta.statuses[0]?.id || 28);
  const initialPriority = p && p.priority_id ? p.priority_id : 0;
  document.getElementById('proj-status').value = String(initialStatus);
  document.getElementById('proj-priority').value = String(initialPriority);

  renderStatusPills('proj-status-pills', 'proj-status');
  renderPriorityPills('proj-priority-pills', 'proj-priority');

  document.getElementById('proj-budget').value = p && p.budget ? p.budget : '';
  document.getElementById('proj-start-date').value = p && p.start_date ? String(p.start_date).substring(0, 10) : todayStr;
  document.getElementById('proj-end-date').value = p && p.end_date ? String(p.end_date).substring(0, 10) : '';
  document.getElementById('proj-task-accessibility').value = p ? (p.task_accessibility || 'assigned_users') : 'assigned_users';
  document.getElementById('proj-time-entries').checked = p ? Boolean(p.enable_tasks_time_entries) : true;
  document.getElementById('proj-description').value = p ? stripHtml(p.description) : '';
  document.getElementById('proj-send-email').checked = true;

  const selectedUsers = p ? (p.user_ids || []) : [state.user.id];
  renderAvatarChipCheckboxes('proj-users-checkboxes', 'proj_user_ids', selectedUsers);

  const selectedTags = p ? (p.tag_ids || []) : [];
  document.getElementById('proj-tags-checkboxes').innerHTML = (state.meta.tags || []).map(t => `
    <label class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 cursor-pointer text-[11px] font-medium">
      <input type="checkbox" name="proj_tag_ids" value="${t.id}" ${selectedTags.includes(Number(t.id)) ? 'checked' : ''} class="rounded text-blue-600" />
      <span>#${t.title}</span>
    </label>
  `).join('') || '<span class="text-slate-400">No tags available</span>';

  lucide.createIcons();
};

window.closeProjectModal = function() {
  document.getElementById('project-modal').classList.add('hidden');
};

window.deleteProject = async function(projectId) {
  if (!confirm(`Delete Project #${projectId} and its tasks?`)) return;
  try {
    await apiFetch(`/api/projects/${projectId}`, { method: 'DELETE' });
    showToast(`Project #${projectId} deleted`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openTaskModal = function(taskId = null, preselectedProjectId = null) {
  document.getElementById('task-modal').classList.remove('hidden');

  document.getElementById('task-project').innerHTML = state.projects.map(p =>
    `<option value="${p.id}">${p.title}</option>`
  ).join('');

  const todayStr = new Date().toISOString().substring(0, 10);
  const t = taskId ? state.tasks.find(x => Number(x.id) === Number(taskId)) : null;

  document.getElementById('task-modal-title').textContent = t ? `Edit Task #${t.id}` : 'Assign New Task';
  document.getElementById('task-id').value = t ? t.id : '';
  document.getElementById('task-title').value = t ? t.title : '';
  document.getElementById('task-project').value = t
    ? t.project_id
    : (preselectedProjectId || state.projects[0]?.id || '');

  const initialStatus = t && t.status_id ? t.status_id : (state.meta.statuses[0]?.id || 28);
  const initialPriority = t && t.priority_id ? t.priority_id : 0;
  document.getElementById('task-status').value = String(initialStatus);
  document.getElementById('task-priority').value = String(initialPriority);

  renderStatusPills('task-status-pills', 'task-status');
  renderPriorityPills('task-priority-pills', 'task-priority');

  document.getElementById('task-start-date').value = t && t.start_date ? String(t.start_date).substring(0, 10) : todayStr;
  document.getElementById('task-due-date').value = t && t.due_date ? String(t.due_date).substring(0, 10) : todayStr;

  document.getElementById('task-start-time').value = t && t.start_time ? String(t.start_time).substring(0, 5) : '09:00';
  document.getElementById('task-end-time').value = t && t.end_time ? String(t.end_time).substring(0, 5) : '11:00';

  document.getElementById('task-is-recurring').checked = t ? Boolean(t.is_recurring) : false;
  document.getElementById('task-recurring-frequency').value = t && t.recurring_frequency ? t.recurring_frequency : 'daily';
  document.getElementById('task-recurring-occurrences').value = t && t.recurring_occurrences ? t.recurring_occurrences : '';

  document.getElementById('task-enable-reminder').checked = t ? Boolean(t.has_reminder) : false;
  document.getElementById('task-reminder-frequency').value = t && t.reminder_frequency ? t.reminder_frequency : 'daily';
  document.getElementById('task-reminder-time').value = t && t.reminder_time ? String(t.reminder_time).substring(0, 5) : '09:00';

  document.getElementById('task-completion').value = t ? (t.completion_percentage || 0) : 0;
  document.getElementById('task-description').value = t ? stripHtml(t.description) : '';
  document.getElementById('task-send-email').checked = true;

  const selectedUsers = t ? (t.user_ids || []) : [];
  renderAvatarChipCheckboxes('task-users-checkboxes', 'task_user_ids', selectedUsers);

  lucide.createIcons();
};

window.closeTaskModal = function() {
  document.getElementById('task-modal').classList.add('hidden');
};

window.deleteTask = async function(taskId) {
  if (!confirm(`Delete Task #${taskId}?`)) return;
  try {
    await apiFetch(`/api/tasks/${taskId}`, { method: 'DELETE' });
    showToast(`Task #${taskId} deleted`);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openUserModal = function(userId = null) {
  document.getElementById('user-modal').classList.remove('hidden');

  document.getElementById('usr-role').innerHTML = state.meta.roles.filter(r => r.guard_name === 'web').map(r =>
    `<option value="${r.id}">${r.name}</option>`
  ).join('');

  const u = userId ? state.meta.users.find(x => Number(x.id) === Number(userId)) : null;
  document.getElementById('user-modal-title').textContent = u ? `Edit Member: ${u.first_name} ${u.last_name}` : 'Add Team Member';
  document.getElementById('usr-id').value = u ? u.id : '';
  document.getElementById('usr-first-name').value = u ? u.first_name : '';
  document.getElementById('usr-last-name').value = u ? u.last_name : '';
  document.getElementById('usr-email').value = u ? u.email : '';
  document.getElementById('usr-phone').value = u ? (u.phone || '') : '';
  document.getElementById('usr-status').value = u ? String(u.status) : '1';
  document.getElementById('usr-password').value = '';
  document.getElementById('usr-password').required = !u;
  document.getElementById('usr-pass-hint').textContent = u ? '(Leave blank to keep existing)' : '(Required for new users)';

  if (u && u.role_ids) {
    document.getElementById('usr-role').value = String(u.role_ids).split(',')[0];
  }

  const userWsIds = u && u.workspace_ids ? String(u.workspace_ids).split(',').map(Number) : state.meta.workspaces.map(w => Number(w.id));
  document.getElementById('usr-workspaces-checkboxes').innerHTML = state.meta.workspaces.map(w => `
    <label class="flex items-center gap-2 p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
      <input type="checkbox" name="usr_ws_ids" value="${w.id}" ${userWsIds.includes(Number(w.id)) ? 'checked' : ''} class="rounded text-blue-600" />
      <span class="truncate">${w.title}</span>
    </label>
  `).join('');

  loadUserModalBreaks(u ? u.id : null);
};

window.closeUserModal = function() {
  document.getElementById('user-modal').classList.add('hidden');
};

window.openWorkspaceModal = function(workspaceId = null) {
  const ws = workspaceId ? state.meta.workspaces.find(w => Number(w.id) === Number(workspaceId)) : null;
  document.getElementById('workspace-modal').classList.remove('hidden');
  document.getElementById('ws-id').value = ws ? ws.id : '';
  document.getElementById('workspace-modal-title').textContent = ws ? `Edit Workspace (#${ws.id})` : 'Create Workspace';
  document.getElementById('workspace-modal-submit').textContent = ws ? 'Save Changes' : 'Create Workspace';
  document.getElementById('ws-title').value = ws ? ws.title : '';
  document.getElementById('ws-is-primary').checked = ws ? Number(ws.is_primary) === 1 : false;

  const existingMembers = ws && ws.member_ids
    ? String(ws.member_ids).split(',').map(Number).filter(Boolean)
    : null;

  document.getElementById('ws-users-checkboxes').innerHTML = state.meta.users.map(u => {
    const isChecked = existingMembers ? existingMembers.includes(Number(u.id)) : true;
    return `
      <label class="flex items-center gap-2 p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
        <input type="checkbox" name="ws_user_ids" value="${u.id}" ${isChecked ? 'checked' : ''} class="rounded text-blue-600" />
        <span class="truncate">${u.first_name} ${u.last_name}</span>
      </label>
    `;
  }).join('');
};

window.closeWorkspaceModal = function() {
  document.getElementById('workspace-modal').classList.add('hidden');
};

// ============================================================================
// NAVIGATION & EVENTS
// ============================================================================
window.switchTab = function(tabName) {
  // Prevent navigating to a restricted tab if user lacks permission
  const targetNavBtn = document.querySelector(`.nav-tab[data-tab="${tabName}"]`);
  if (targetNavBtn && targetNavBtn.classList.contains('hidden')) {
    showToast('You do not have permission to access this section.', 'error');
    return;
  }

  state.activeTab = tabName;
  showTabPanel(tabName);
  if (tabName === 'email-settings') {
    loadEmailSettings();
  } else if (tabName === 'meetings') {
    setMeetingsTabMode(state.meetingsTabMode || 'calendar');
  } else if (tabName === 'hr-calendar') {
    initHrUserCalendar();
  } else if (tabName === 'overview') {
    loadOverviewChecklist();
  } else if (tabName === 'checklists') {
    initDailyChecklistsTab();
  } else if (tabName === 'team') {
    setTeamTabMode(workloadReportState.tabMode || 'workload');
  }
  updatePageAddress();
};

// ---- The open page is kept in the address (e.g. #meetings/availability), so reload and the Back button work ----
let restoringPage = false;

function updatePageAddress() {
  if (restoringPage || !state.user) return;
  const sub = {
    meetings: state.meetingsTabMode,
    checklists: checklistState.subtab,
    'email-settings': state.settingsSubtab
  }[state.activeTab];
  const hash = `#${state.activeTab}${sub ? `/${sub}` : ''}`;
  if (hash === location.hash) return;
  const samePage = location.hash.slice(1).split('/')[0] === state.activeTab;
  history[samePage || !location.hash ? 'replaceState' : 'pushState'](null, '', hash);
}

// The page named in the address, or the Executive Summary when it is unknown or not allowed for this user
function readPageAddress() {
  const [tab, sub = ''] = location.hash.slice(1).split('/');
  const navBtn = Array.from(document.querySelectorAll('.nav-tab')).find(b => b.dataset.tab === tab);
  return navBtn && !navBtn.classList.contains('hidden') ? { tab, sub } : { tab: 'overview', sub: '' };
}

function openPageFromAddress() {
  const { tab, sub } = readPageAddress();
  restoringPage = true;
  try {
    if (tab === 'meetings' && ['calendar', 'availability', 'list', 'report'].includes(sub)) state.meetingsTabMode = sub;
    if (tab === 'checklists' && ['my', 'team', 'kpi'].includes(sub)) checklistState.subtab = sub;
    switchTab(tab);
    if (tab === 'email-settings') switchSettingsSubtab(sub);
  } finally {
    restoringPage = false;
  }
  updatePageAddress();
}

window.addEventListener('popstate', () => {
  if (state.user) openPageFromAddress();
});

// Shows a page and highlights it in the menus, without loading its data
function showTabPanel(tabName) {
  document.querySelectorAll('.tab-panel').forEach(el => el.classList.add('hidden'));
  document.getElementById(`tab-${tabName}`)?.classList.remove('hidden');

  // Toggle active classes WITHOUT wiping hidden or permission-gate classes
  const activeCls = ['font-semibold', 'bg-blue-50', 'text-blue-700', 'dark:bg-blue-950/60', 'dark:text-blue-300'];
  const inactiveCls = ['font-medium', 'text-slate-600', 'dark:text-slate-300', 'hover:bg-slate-100', 'dark:hover:bg-slate-700/60'];
  document.querySelectorAll('.nav-tab').forEach(btn => {
    if (btn.dataset.tab === tabName) {
      btn.classList.remove(...inactiveCls);
      btn.classList.add(...activeCls);
    } else {
      btn.classList.remove(...activeCls);
      btn.classList.add(...inactiveCls);
    }
  });

  // Update mobile bottom nav active highlight
  document.querySelectorAll('.mobile-nav-btn').forEach(btn => {
    const isAct = btn.dataset.mobileTab === tabName;
    btn.classList.toggle('text-blue-600', isAct);
    btn.classList.toggle('font-semibold', isAct);
    btn.classList.toggle('text-slate-500', !isAct);
    btn.classList.toggle('dark:text-slate-400', !isAct);
    btn.classList.toggle('font-medium', !isAct);
  });

  // Auto-close mobile drawer when switching tabs on small screens
  toggleMobileSidebar(false);

  const titles = {
    overview: 'Executive Summary & Today\'s Schedule',
    projects: 'Projects Management',
    tasks: 'Tasks & Time-Slot Execution',
    checklists: 'Checklists',
    meetings: 'Meetings & Agendas',
    'hr-calendar': 'User Calendar & Availability (HR)',
    team: 'Team Members & Workload',
    clients: 'Clients Directory',
    workspaces: 'Workspaces',
    cron: 'Automated Cron Scheduler & Email Engine',
    'email-settings': 'Settings',
    settings: 'Company Calendar, Statuses, Priorities, Tags & Roles',
    activity: 'System Audit Log & Leave Approvals'
  };
  document.getElementById('page-title').textContent = titles[tabName] || 'Task Manager';
}

// ============================================================================
// TAB 3B: DAILY MANDATORY CHECKLISTS & MONTHLY / YEARLY KPI SCORECARD
// ============================================================================
const checklistState = {
  subtab: 'my', // 'my' | 'team' | 'kpi'
  kpiPeriod: 'monthly', // 'monthly' | 'yearly'
  lastData: null,
  lastKpi: null
};

window.initDailyChecklistsTab = function() {
  const uae = typeof getUaeNow === 'function' ? getUaeNow() : { dateStr: localDateStr(new Date()) };
  const dateEl = document.getElementById('cl-date-input');
  if (dateEl && !dateEl.value) dateEl.value = uae.dateStr;

  const kpiMonth = document.getElementById('cl-kpi-month');
  if (kpiMonth && !kpiMonth.value) kpiMonth.value = uae.dateStr.substring(0, 7);
  const kpiYear = document.getElementById('cl-kpi-year');
  if (kpiYear && !kpiYear.value) kpiYear.value = uae.dateStr.substring(0, 4);

  const isAdmin = Boolean(state.user?.isAdminOrHasAllDataAccess || state.user?.isStrictAdmin);
  document.getElementById('cl-subtab-team')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('btn-cl-add-item')?.classList.toggle('hidden', !isAdmin);

  const userSel = document.getElementById('cl-user-select');
  if (userSel) {
    if (isAdmin) {
      const curVal = userSel.value || String(state.user?.id || '');
      userSel.innerHTML = (state.meta?.users || []).map(u =>
        `<option value="${u.id}">${escapeHtml(`${u.first_name || ''} ${u.last_name || ''}`.trim())}</option>`
      ).join('');
      if (curVal) userSel.value = curVal;
      userSel.classList.remove('hidden');
    } else {
      userSel.classList.add('hidden');
    }
  }

  setChecklistSubtab(checklistState.subtab || (isAdmin ? 'team' : 'my'));
};

window.setChecklistSubtab = function(tab) {
  const valid = ['my', 'team', 'kpi'];
  const target = valid.includes(tab) ? tab : 'my';
  checklistState.subtab = target;
  updatePageAddress();

  ['my', 'team', 'kpi'].forEach(k => {
    document.getElementById(`cl-view-${k}`)?.classList.toggle('hidden', k !== target);
    const btn = document.getElementById(`cl-subtab-${k}`);
    if (btn) {
      btn.className = k === target
        ? 'px-2.5 py-1 rounded-md bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
        : 'px-2.5 py-1 rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900';
      if (k === 'team' && !(state.user?.isAdminOrHasAllDataAccess || state.user?.isStrictAdmin)) {
        btn.classList.add('hidden');
      }
    }
  });

  if (target === 'kpi') {
    loadChecklistKpi();
  } else {
    loadDailyChecklists();
  }
};

function formatChecklistDate(dateStr) {
  return new Date(dateStr + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function checklistRepeatText(it) {
  if (it.frequency === 'weekly') {
    return `Weekly: ${BREAK_WEEKDAYS.filter(([d]) => it.weekdays.includes(d)).map(([, name]) => name).join(', ')}`;
  }
  if (it.frequency === 'daily') return 'Daily';
  const [, m, d] = it.start_date.split('-').map(Number);
  if (it.frequency === 'monthly') return `Monthly: day ${d}`;
  if (it.frequency === 'quarterly') return `Every 3 months: day ${d}`;
  return `Yearly: ${d} ${new Date(Date.UTC(2024, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' })}`;
}

// "Daily • 9:00 – 9:30 AM • Added by Haris Khan"
function checklistMetaHtml(it) {
  const time = !it.target_time ? '' : (it.end_time ? formatTimeRange(it.target_time, it.end_time) : formatTime12h(it.target_time));
  const creator = Number(it.created_by) === Number(state.user?.id) ? 'you' : it.created_by_name;
  return `
    <div class="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
      ${it.overdue && !it.checked ? `<strong class="text-red-600 dark:text-red-400">Overdue since ${formatChecklistDate(it.due_date)}</strong> • ` : ''}${[checklistRepeatText(it), time, creator ? `Added by <strong class="text-slate-700 dark:text-slate-200">${escapeHtml(creator)}</strong>` : ''].filter(Boolean).join(' • ')}
    </div>
  `;
}

// Edit and Delete, only for the person who added the item and admins. The column stays for managers so rows line up.
function checklistActionsHtml(it, keepSpace) {
  if (!it.can_manage) return keepSpace ? '<div class="hidden md:block w-24 shrink-0"></div>' : '';
  return `
    <div class="w-24 shrink-0 flex items-center justify-end gap-1">
      <button type="button" onclick="openChecklistItemModal('${it.id}')" class="px-1.5 py-1 rounded text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40">Edit</button>
      <button type="button" onclick="deleteChecklistItem('${it.id}')" class="px-1.5 py-1 rounded text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40">Delete</button>
    </div>
  `;
}

function findChecklistItem(itemId) {
  const data = checklistState.lastData || {};
  return [...(data.items || []), ...(data.laterItems || [])].find(i => i.id === itemId);
}

window.loadDailyChecklists = async function() {
  const dateEl = document.getElementById('cl-date-input');
  const dateStr = dateEl?.value || (typeof getUaeNow === 'function' ? getUaeNow().dateStr : localDateStr(new Date()));
  const userSel = document.getElementById('cl-user-select');
  const uid = (state.user?.isAdminOrHasAllDataAccess || state.user?.isStrictAdmin) && userSel?.value
    ? userSel.value
    : String(state.user?.id || '');

  try {
    const res = await apiFetch(`/api/checklists?date=${encodeURIComponent(dateStr)}&user_id=${encodeURIComponent(uid)}`);
    checklistState.lastData = res;

    // Off-day banner
    const offEl = document.getElementById('cl-offday-banner');
    if (offEl) {
      if (res.offDay && res.offDay.isOff) {
        offEl.textContent = `🏖 ${dateStr} is marked as ${res.offDay.label}. Checklists are paused for KPI on off-days/holidays.`;
        offEl.classList.remove('hidden');
      } else {
        offEl.classList.add('hidden');
      }
    }

    // View 1: Compact 1-Row-Per-Item Checklist
    const items = res.items || [];
    const doneCount = items.filter(i => i.checked).length;
    const totalCount = items.length;
    const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

    const pill = document.getElementById('cl-header-pill');
    if (pill) pill.textContent = `${doneCount} / ${totalCount} Done`;
    const ownerEl = document.getElementById('cl-owner-name');
    if (ownerEl) ownerEl.textContent = `${res.selectedUser?.name || 'My'} — Checklist`;
    const bar = document.getElementById('cl-progress-bar');
    if (bar) bar.style.width = `${pct}%`;
    const pctEl = document.getElementById('cl-progress-pct');
    if (pctEl) pctEl.textContent = `${pct}%`;

    const listEl = document.getElementById('cl-items-list');
    if (listEl) {
      if (items.length === 0) {
        listEl.innerHTML = `<div class="p-6 text-center text-xs text-slate-500">Nothing due for <strong>${escapeHtml(res.selectedUser?.name || 'this user')}</strong> on this date.${res.isAdminView ? ' Click <strong>+ Add Item</strong> above to create one.' : ''}</div>`;
      } else {
        listEl.innerHTML = items.map(it => {
          const timeBadge = it.checked
            ? `<span class="font-bold ${it.is_late ? 'text-amber-600' : 'text-emerald-600'}">✓ ${formatTime12h(it.checked_at)}${it.is_late ? ' • Late' : ''}</span>`
            : `<button type="button" onclick="toggleChecklistItem('${it.id}', true)" class="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold">Mark Done</button>`;
          return `
            <div class="px-4 py-2.5 flex flex-wrap md:flex-nowrap items-center gap-3 text-xs hover:bg-slate-50/70 dark:hover:bg-slate-900/30">
              <label class="flex items-start gap-2.5 min-w-[230px] flex-1 cursor-pointer">
                <input type="checkbox" ${it.checked ? 'checked' : ''} onchange="toggleChecklistItem('${it.id}', this.checked)"
                  class="w-4 h-4 mt-0.5 rounded text-emerald-600 cursor-pointer shrink-0" />
                <div class="min-w-0">
                  <div class="font-semibold text-slate-900 dark:text-white ${it.checked ? 'line-through opacity-60' : ''}">${escapeHtml(it.title)}</div>
                  ${checklistMetaHtml(it)}
                </div>
              </label>
              <input id="cl-remark-${it.id}" type="text" value="${escapeHtml(it.comment || '')}"
                onblur="saveChecklistRemark('${it.id}')"
                placeholder="Add short remark / proof note..."
                class="w-full md:w-64 px-2.5 py-1 rounded-md bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-xs text-slate-800 dark:text-white" />
              <div class="shrink-0 flex items-center justify-end gap-2 md:min-w-[8rem]">${timeBadge}</div>
              ${checklistActionsHtml(it, res.isAdminView)}
            </div>
          `;
        }).join('');
      }
    }

    // Weekly, monthly... items that aren't due on this date
    const later = res.laterItems || [];
    document.getElementById('cl-later-wrap').classList.toggle('hidden', !later.length);
    document.getElementById('cl-later-title').textContent = `Not due on this date (${later.length})`;
    document.getElementById('cl-later-list').innerHTML = later.map(it => `
      <div class="px-4 py-2.5 flex flex-wrap items-center gap-3 text-xs">
        <div class="min-w-0 flex-1">
          <div class="font-semibold text-slate-900 dark:text-white">${escapeHtml(it.title)}</div>
          ${checklistMetaHtml(it)}
        </div>
        <span class="text-slate-600 dark:text-slate-300">${it.next_due ? `Next: ${formatChecklistDate(it.next_due)}` : ''}</span>
        ${checklistActionsHtml(it, res.isAdminView)}
      </div>
    `).join('');

    // View 2: Compact Team Board (Admin)
    const board = res.teamBoard || [];
    const sumEl = document.getElementById('cl-team-summary');
    if (sumEl) {
      const fullDone = board.filter(u => u.pct === 100).length;
      const inProg = board.filter(u => u.pct > 0 && u.pct < 100).length;
      const notStart = board.filter(u => u.total > 0 && u.pct === 0).length;
      sumEl.innerHTML = `
        <span><strong>${board.length}</strong> Staff</span>
        <span class="text-emerald-600"><strong>${fullDone}</strong> Complete</span>
        <span class="text-amber-600"><strong>${inProg}</strong> In Progress</span>
        <span class="text-red-600"><strong>${notStart}</strong> Not Started</span>
      `;
    }
    const tbody = document.getElementById('cl-team-tbody');
    if (tbody) {
      if (board.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-400">No checklists created yet. Click <strong>+ Add Item</strong> to assign one to any employee.</td></tr>`;
      } else {
        tbody.innerHTML = board.map(u => {
          const barCls = u.pct === 100 ? 'bg-emerald-500' : (u.pct > 0 ? 'bg-amber-500' : 'bg-red-500');
          const txtCls = !u.total ? 'text-slate-500' : u.pct === 100 ? 'text-emerald-600' : (u.pct > 0 ? 'text-amber-600' : 'text-red-600');
          const statusLbl = !u.total ? 'Nothing due' : (u.pct === 100 ? 'Complete' : (u.pct > 0 ? 'Pending' : 'Not Started'));
          return `
            <tr class="hover:bg-slate-50 dark:hover:bg-slate-900/40">
              <td class="py-2.5 px-3">
                <div class="font-bold text-slate-900 dark:text-white">${escapeHtml(u.name)}</div>
                <div class="text-[10px] text-slate-400">${escapeHtml(u.role)}</div>
              </td>
              <td class="py-2.5 px-3">
                <div class="flex items-center gap-2">
                  <div class="flex-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                    <div class="h-full rounded-full ${barCls}" style="width:${u.pct}%"></div>
                  </div>
                  <span class="font-bold">${u.done}/${u.total}</span>
                </div>
              </td>
              <td class="py-2.5 px-3 font-bold ${txtCls}">${statusLbl}</td>
              <td class="py-2.5 px-3 font-mono">${u.last_check ? formatTime12h(u.last_check) : '—'}</td>
              <td class="py-2.5 px-3 text-slate-500 max-w-[240px] truncate">${escapeHtml(u.latest_comment || '—')}</td>
              <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                <button type="button" onclick="inspectUserChecklist(${u.user_id})" class="text-blue-600 hover:underline font-semibold">View</button>
                ${u.total && u.pct < 100 ? `<button type="button" onclick="remindChecklistPending(${u.user_id})" title="Send Email + WhatsApp reminder" class="px-2 py-0.5 rounded bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 font-semibold">🔔</button>` : ''}
              </td>
            </tr>
          `;
        }).join('');
      }
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---- "Today's Checklist" on the Executive Summary page ----
let overviewChecklistItems = [];
let overviewChecklistRequest = 0;

window.loadOverviewChecklist = async function() {
  if (!state.user) return;
  const reqId = ++overviewChecklistRequest;
  const box = document.getElementById('widget-checklist');
  let res;
  try {
    res = await apiFetch(`/api/checklists?date=${getUaeNow().dateStr}&user_id=${state.user.id}`);
  } catch (err) {
    console.warn('Could not load today\'s checklist:', err.message);
    return;
  }
  if (reqId !== overviewChecklistRequest) return;

  const mine = res.items || [];
  const team = (res.teamBoard || []).filter(u => u.total > 0 && u.user_id !== Number(state.user.id));
  overviewChecklistItems = mine;
  box.style.display = mine.length || team.length ? '' : 'none';

  const mineDone = mine.filter(it => it.checked).length;
  const teamDone = team.reduce((n, u) => n + u.done, 0);
  const teamTotal = team.reduce((n, u) => n + u.total, 0);
  document.getElementById('ov-cl-summary').textContent = [
    res.offDay?.isOff ? `Off day: ${res.offDay.label}` : '',
    mine.length ? `You: ${mineDone} of ${mine.length} done` : '',
    team.length ? `Team: ${teamDone} of ${teamTotal} done` : ''
  ].filter(Boolean).join(' • ');

  document.getElementById('ov-cl-mine').innerHTML = mine.map(it => `
    <div class="px-5 py-2.5 flex items-center gap-3 text-xs">
      <label class="flex items-start gap-2.5 min-w-0 flex-1 cursor-pointer">
        <input type="checkbox" ${it.checked ? 'checked' : ''} onchange="toggleOverviewChecklistItem(this, '${it.id}')"
          class="w-4 h-4 mt-0.5 rounded text-emerald-600 cursor-pointer shrink-0" />
        <div class="min-w-0">
          <div class="font-semibold text-slate-900 dark:text-white ${it.checked ? 'line-through opacity-60' : ''}">${escapeHtml(it.title)}</div>
          ${checklistMetaHtml(it)}
        </div>
      </label>
      ${it.checked ? `<span class="shrink-0 font-bold ${it.is_late ? 'text-amber-600' : 'text-emerald-600'}">✓ ${formatTime12h(it.checked_at)}${it.is_late ? ' • Late' : ''}</span>` : ''}
    </div>
  `).join('');

  const teamEl = document.getElementById('ov-cl-team');
  teamEl.classList.toggle('hidden', !team.length);
  teamEl.classList.toggle('border-t', mine.length > 0);
  teamEl.innerHTML = team.map(u => {
    const pending = u.pending || [];
    return `
      <button type="button" onclick="openChecklistFor(${u.user_id})" class="text-left p-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:border-blue-400 text-xs flex flex-col gap-2">
        <span class="w-full flex items-center justify-between gap-2">
          <strong class="text-slate-900 dark:text-white truncate">${escapeHtml(u.name)}</strong>
          <span class="shrink-0 font-semibold ${pending.length ? 'text-slate-600 dark:text-slate-300' : 'text-emerald-600'}">${pending.length ? `${u.done} of ${u.total} done` : '✓ All done'}</span>
        </span>
        <span class="block w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden"><span class="block h-full rounded-full bg-emerald-500" style="width:${u.pct}%"></span></span>
        ${pending.length ? `<span class="block w-full space-y-1 text-[11px] text-slate-600 dark:text-slate-300">
          ${pending.slice(0, 3).map(p => {
            const time = !p.target_time ? '' : (p.end_time ? formatTimeRange(p.target_time, p.end_time) : formatTime12h(p.target_time));
            return `<span class="block truncate" title="${escapeHtml(p.title)}">${p.overdue ? '<strong class="text-red-600 dark:text-red-400">Overdue</strong> ' : ''}${escapeHtml(p.title)}${time ? ` <span class="text-slate-500 dark:text-slate-400">(${time})</span>` : ''}</span>`;
          }).join('')}
          ${pending.length > 3 ? `<span class="block text-slate-500 dark:text-slate-400">+${pending.length - 3} more pending</span>` : ''}
        </span>` : ''}
      </button>
    `;
  }).join('');
};

window.toggleOverviewChecklistItem = async function(box, itemId) {
  const it = overviewChecklistItems.find(i => i.id === itemId);
  if (!it) return;
  box.disabled = true;
  try {
    const res = await apiFetch('/api/checklists/check', {
      method: 'POST',
      body: JSON.stringify({ item_id: itemId, date: it.due_date, checked: box.checked, comment: it.comment })
    });
    showToast(res.message || 'Updated');
  } catch (err) {
    showToast(err.message, 'error');
  }
  await loadOverviewChecklist();
};

// Opens the Checklists page on today's list of one person
window.openChecklistFor = function(userId) {
  document.getElementById('cl-date-input').value = getUaeNow().dateStr;
  checklistState.subtab = 'my';
  const sel = document.getElementById('cl-user-select');
  sel.innerHTML = `<option value="${Number(userId)}"></option>`; // picked up as the current choice when the tab fills the list
  sel.value = String(userId);
  switchTab('checklists');
};

window.inspectUserChecklist = function(userId) {
  const sel = document.getElementById('cl-user-select');
  if (sel) sel.value = String(userId);
  setChecklistSubtab('my');
};

window.toggleChecklistItem = async function(itemId, checked) {
  // An overdue item is saved on the day it was due
  const dateStr = findChecklistItem(itemId)?.due_date || document.getElementById('cl-date-input')?.value || '';
  const comment = document.getElementById(`cl-remark-${itemId}`)?.value.trim() || '';
  try {
    const res = await apiFetch('/api/checklists/check', {
      method: 'POST',
      body: JSON.stringify({ item_id: itemId, date: dateStr, checked: Boolean(checked), comment })
    });
    showToast(res.message || 'Updated');
  } catch (err) {
    showToast(err.message, 'error');
  }
  await loadDailyChecklists();
};

window.saveChecklistRemark = async function(itemId) {
  // An overdue item is saved on the day it was due
  const dateStr = findChecklistItem(itemId)?.due_date || document.getElementById('cl-date-input')?.value || '';
  const comment = document.getElementById(`cl-remark-${itemId}`)?.value.trim() || '';
  const item = (checklistState.lastData?.items || []).find(i => i.id === itemId);
  if (!item || (item.comment || '') === comment) return;
  try {
    await apiFetch('/api/checklists/check', {
      method: 'POST',
      body: JSON.stringify({ item_id: itemId, date: dateStr, checked: item.checked, comment })
    });
    item.comment = comment;
    showToast('Remark saved');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openChecklistItemModal = function(itemId = null) {
  const it = itemId ? findChecklistItem(itemId) : null;
  checklistState.editingId = it ? it.id : null;
  const viewedDate = document.getElementById('cl-date-input').value || getUaeNow().dateStr;

  const sel = document.getElementById('cl-new-user');
  sel.innerHTML = (state.meta?.users || []).map(u =>
    `<option value="${u.id}">${escapeHtml(`${u.first_name || ''} ${u.last_name || ''}`.trim())}</option>`
  ).join('');
  sel.value = String(it ? it.user_id : (document.getElementById('cl-user-select').value || state.user?.id));
  sel.disabled = Boolean(it);

  document.getElementById('cl-modal-title').textContent = it ? 'Edit Checklist Item' : 'Add Checklist Item';
  document.getElementById('cl-new-title').value = it ? it.title : '';
  document.getElementById('cl-new-time').value = it ? it.target_time : '';
  document.getElementById('cl-new-end-time').value = it ? it.end_time : '';
  document.getElementById('cl-new-mandatory').checked = it ? it.is_mandatory : true;
  document.getElementById('cl-new-frequency').value = it ? it.frequency : 'daily';
  document.getElementById('cl-new-start-date').value = (it && it.start_date) || viewedDate;
  document.getElementById('cl-new-weekdays').innerHTML = breakWeekdayPickerHtml(
    it && it.weekdays.length ? it.weekdays : [new Date(viewedDate + 'T12:00:00Z').getUTCDay()]
  );
  syncChecklistFrequency();
  document.getElementById('checklist-item-modal').classList.remove('hidden');
};

window.syncChecklistFrequency = function() {
  const freq = document.getElementById('cl-new-frequency').value;
  document.getElementById('cl-new-weekdays-wrap').classList.toggle('hidden', freq !== 'weekly');
  document.getElementById('cl-new-start-wrap').classList.toggle('hidden', freq === 'daily' || freq === 'weekly');
  document.getElementById('cl-new-start-hint').textContent =
    `Repeats on the same date ${{ monthly: 'every month', quarterly: 'every 3 months', yearly: 'every year' }[freq] || ''}. If that is an off day, it moves to the next working day.`;
};

window.closeChecklistItemModal = function() {
  document.getElementById('checklist-item-modal')?.classList.add('hidden');
};

window.deleteChecklistItem = async function(itemId) {
  const title = findChecklistItem(itemId)?.title || 'this item';
  if (!confirm(`Delete "${title}"? Its past results will also leave the KPI Scorecard.`)) return;
  try {
    await apiFetch(`/api/checklists/items/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
    showToast('Checklist item removed');
    await loadDailyChecklists();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.remindChecklistPending = async function(userId = null) {
  const dateStr = document.getElementById('cl-date-input')?.value || '';
  try {
    const res = await apiFetch('/api/checklists/remind', {
      method: 'POST',
      body: JSON.stringify({ date: dateStr, user_id: userId })
    });
    showToast(res.message || 'Reminder sent!');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.setChecklistKpiPeriod = function(period) {
  checklistState.kpiPeriod = period === 'yearly' ? 'yearly' : 'monthly';
  document.getElementById('cl-kpi-month')?.classList.toggle('hidden', checklistState.kpiPeriod !== 'monthly');
  document.getElementById('cl-kpi-year')?.classList.toggle('hidden', checklistState.kpiPeriod !== 'yearly');
  const mBtn = document.getElementById('cl-kpi-btn-monthly');
  const yBtn = document.getElementById('cl-kpi-btn-yearly');
  if (mBtn) mBtn.className = checklistState.kpiPeriod === 'monthly' ? 'px-2.5 py-0.5 rounded bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-2xs' : 'px-2.5 py-0.5 rounded text-slate-600 dark:text-slate-400';
  if (yBtn) yBtn.className = checklistState.kpiPeriod === 'yearly' ? 'px-2.5 py-0.5 rounded bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-2xs' : 'px-2.5 py-0.5 rounded text-slate-600 dark:text-slate-400';
  loadChecklistKpi();
};

window.loadChecklistKpi = async function() {
  const period = checklistState.kpiPeriod || 'monthly';
  const month = document.getElementById('cl-kpi-month')?.value || '';
  const year = document.getElementById('cl-kpi-year')?.value || '';
  try {
    const res = await apiFetch(`/api/checklists/kpi?period=${period}&month=${encodeURIComponent(month)}&year=${encodeURIComponent(year)}`);
    checklistState.lastKpi = res;
    const rows = res.scorecard || [];
    const tbody = document.getElementById('cl-kpi-tbody');
    if (!tbody) return;
    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="py-6 text-center text-slate-400">No checklist KPI data available for this period yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = rows.map(r => {
      const rateCls = r.completion_rate >= 85 ? 'text-emerald-600' : (r.completion_rate >= 65 ? 'text-amber-600' : 'text-red-600');
      const gradeCls = r.grade.startsWith('A') ? 'bg-emerald-100 text-emerald-800' : (r.grade === 'B' ? 'bg-blue-100 text-blue-800' : (r.grade === 'C' ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-700'));
      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-900/40">
          <td class="py-2.5 px-3">
            <div class="font-bold text-slate-900 dark:text-white">${escapeHtml(r.name)}</div>
            <div class="text-[10px] text-slate-400">${escapeHtml(r.role)}</div>
          </td>
          <td class="py-2.5 px-2 text-center font-semibold">${r.daily_items_count}</td>
          <td class="py-2.5 px-2 text-center">${r.working_days}</td>
          <td class="py-2.5 px-3 text-center font-bold ${rateCls}">${r.completion_rate}% <span class="font-normal text-[10px] text-slate-400">(${r.completed_items}/${r.expected_items})</span></td>
          <td class="py-2.5 px-3 text-center font-semibold">${r.on_time_rate}%</td>
          <td class="py-2.5 px-2 text-center font-bold text-emerald-600">${r.perfect_days}</td>
          <td class="py-2.5 px-2 text-center font-bold ${r.missed_items > 0 ? 'text-red-600' : 'text-slate-400'}">${r.missed_items}</td>
          <td class="py-2.5 px-3 text-right"><span class="px-2 py-0.5 rounded font-bold text-[11px] ${gradeCls}">${r.grade}</span></td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.exportChecklistKpiCsv = function() {
  const data = checklistState.lastKpi;
  if (!data || !data.scorecard || !data.scorecard.length) {
    return showToast('No KPI data to export.', 'error');
  }
  const header = ['Employee', 'Role', 'Items', 'Working Days', 'Completed', 'Expected', 'Completion %', 'On-Time %', 'Perfect Days', 'Missed', 'Grade'];
  const lines = [header.join(',')];
  data.scorecard.forEach(r => {
    lines.push([
      `"${String(r.name).replace(/"/g, '""')}"`,
      `"${String(r.role).replace(/"/g, '""')}"`,
      r.daily_items_count,
      r.working_days,
      r.completed_items,
      r.expected_items,
      `${r.completion_rate}%`,
      `${r.on_time_rate}%`,
      r.perfect_days,
      r.missed_items,
      r.grade
    ].join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `daily-checklist-kpi-${data.period === 'yearly' ? data.year : data.month}.csv`;
  a.click();
  URL.revokeObjectURL(url);
};

// ============================================================================
// TAB 4B: HR USER-WISE VISUAL WEEKLY CALENDAR (FREE / MEETINGS / TASKS / LEAVES)
// ============================================================================
const hrCalState = {
  selectedUserId: null,
  view: 'weekly', // 'weekly' | 'monthly' | 'yearly'
  anchorDate: null, // YYYY-MM-DD
  weekStart: null, // kept synced with anchorDate
  lastData: null
};

function getMondayOfWeekStr(baseDateStr = null) {
  const str = baseDateStr || localDateStr(new Date());
  const dt = new Date(str + 'T12:00:00Z');
  const dow = dt.getUTCDay();
  const diff = dow === 0 ? -6 : 1 - dow;
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt.toISOString().substring(0, 10);
}

window.initHrUserCalendar = function() {
  if (!hrCalState.anchorDate) hrCalState.anchorDate = localDateStr(new Date());
  hrCalState.weekStart = getMondayOfWeekStr(hrCalState.anchorDate);
  if (!hrCalState.selectedUserId) {
    hrCalState.selectedUserId = Number(state.user?.id || state.meta?.users?.[0]?.id || 1);
  }
  syncHrCalViewButtons();
  renderHrCalUserStrip();
  loadHrUserCalendar();
};

function syncHrCalViewButtons() {
  ['daily', 'weekly', 'monthly', 'yearly'].forEach(v => {
    const btn = document.getElementById(`btn-hrcal-${v}`);
    const active = hrCalState.view === v;
    if (btn) {
      btn.className = active
        ? 'px-2.5 py-1.5 rounded-md bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-2xs'
        : 'px-2.5 py-1.5 rounded-md text-slate-500 dark:text-slate-400 hover:text-slate-900';
    }
  });
  document.getElementById('hr-cal-daily-wrap')?.classList.toggle('hidden', hrCalState.view !== 'daily');
  document.getElementById('hr-cal-weekly-wrap')?.classList.toggle('hidden', hrCalState.view !== 'weekly');
  document.getElementById('hr-cal-monthly-wrap')?.classList.toggle('hidden', hrCalState.view !== 'monthly');
  document.getElementById('hr-cal-yearly-wrap')?.classList.toggle('hidden', hrCalState.view !== 'yearly');
}

window.setHrCalView = function(view) {
  hrCalState.view = view;
  syncHrCalViewButtons();
  loadHrUserCalendar();
};

window.shiftHrCalendarPeriod = function(dir) {
  if (dir === 0 || !hrCalState.anchorDate) {
    hrCalState.anchorDate = localDateStr(new Date());
  } else {
    const dt = new Date(hrCalState.anchorDate + 'T12:00:00Z');
    if (hrCalState.view === 'daily') dt.setUTCDate(dt.getUTCDate() + dir);
    else if (hrCalState.view === 'weekly') dt.setUTCDate(dt.getUTCDate() + dir * 7);
    else if (hrCalState.view === 'monthly') dt.setUTCMonth(dt.getUTCMonth() + dir);
    else dt.setUTCFullYear(dt.getUTCFullYear() + dir);
    hrCalState.anchorDate = dt.toISOString().substring(0, 10);
  }
  hrCalState.weekStart = getMondayOfWeekStr(hrCalState.anchorDate);
  loadHrUserCalendar();
};

window.drillHrCalToMonth = function(yyyyMm) {
  hrCalState.anchorDate = `${yyyyMm}-01`;
  hrCalState.view = 'monthly';
  syncHrCalViewButtons();
  loadHrUserCalendar();
};

window.drillHrCalToWeek = function(dateStr) {
  hrCalState.anchorDate = dateStr;
  hrCalState.weekStart = getMondayOfWeekStr(dateStr);
  hrCalState.view = 'weekly';
  syncHrCalViewButtons();
  loadHrUserCalendar();
};

function renderHrCalUserStrip() {
  const strip = document.getElementById('hr-cal-user-strip');
  const sel = document.getElementById('hr-cal-user-select');
  const countEl = document.getElementById('hr-cal-user-count');
  const users = state.meta?.users || [];

  if (sel) {
    sel.innerHTML = users.map(u => {
      const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim();
      return `<option value="${u.id}" ${Number(u.id) === Number(hrCalState.selectedUserId) ? 'selected' : ''}>${escapeHtml(fullName)}</option>`;
    }).join('');
  }
  if (countEl) {
    const idx = users.findIndex(u => Number(u.id) === Number(hrCalState.selectedUserId));
    countEl.textContent = users.length ? `${idx >= 0 ? idx + 1 : 1} of ${users.length} members` : '';
  }

  if (!strip) return;
  const searchVal = (document.getElementById('hr-cal-user-search')?.value || '').trim().toLowerCase();
  strip.innerHTML = users.map(u => {
    const uid = Number(u.id);
    const isAct = uid === Number(hrCalState.selectedUserId);
    const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim();
    const initials = ((u.first_name?.[0] || '') + (u.last_name?.[0] || '')).toUpperCase();
    const matches = !searchVal || fullName.toLowerCase().includes(searchVal) || String(u.email || '').toLowerCase().includes(searchVal);
    return `
      <button type="button" data-hr-user-name="${escapeHtml(fullName.toLowerCase())}"
        onclick="selectHrCalUser(${uid})"
        class="${matches ? '' : 'hidden '}inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold transition ${
          isAct
            ? 'bg-blue-600 text-white border-blue-600 shadow-xs ring-2 ring-blue-200 dark:ring-blue-900'
            : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-blue-400 hover:bg-blue-50/50'
        }">
        <span class="w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold ${
          isAct ? 'bg-white/25 text-white' : 'bg-blue-100 dark:bg-slate-700 text-blue-700 dark:text-blue-300'
        }">${initials}</span>
        <span>${escapeHtml(fullName)}</span>
      </button>
    `;
  }).join('');
}

window.stepHrCalUser = function(delta) {
  const users = state.meta?.users || [];
  if (!users.length) return;
  const idx = users.findIndex(u => Number(u.id) === Number(hrCalState.selectedUserId));
  const nextIdx = (idx + delta + users.length) % users.length;
  selectHrCalUser(users[nextIdx].id);
};

window.toggleHrCalUserChips = function() {
  const strip = document.getElementById('hr-cal-user-strip');
  const btn = document.getElementById('hr-cal-toggle-chips-btn');
  if (!strip) return;
  const hiddenNow = strip.classList.toggle('hidden');
  if (btn) btn.textContent = hiddenNow ? 'Show All Chips' : 'Hide List';
};

window.jumpHrCalendarToDate = function(dateStr) {
  if (!dateStr) return;
  hrCalState.anchorDate = dateStr;
  hrCalState.weekStart = getMondayOfWeekStr(dateStr);
  loadHrUserCalendar();
};

window.filterHrCalUsers = function(q) {
  const term = String(q || '').trim().toLowerCase();
  document.querySelectorAll('#hr-cal-user-strip button[data-hr-user-name]').forEach(btn => {
    const name = btn.getAttribute('data-hr-user-name') || '';
    btn.classList.toggle('hidden', Boolean(term) && !name.includes(term));
  });
};

window.selectHrCalUser = function(uid) {
  hrCalState.selectedUserId = Number(uid);
  renderHrCalUserStrip();
  loadHrUserCalendar();
};

window.shiftHrCalendarWeek = function(deltaDays) {
  if (deltaDays === 0 || !hrCalState.weekStart) {
    hrCalState.weekStart = getMondayOfWeekStr();
  } else {
    const dt = new Date(hrCalState.weekStart + 'T12:00:00Z');
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    hrCalState.weekStart = dt.toISOString().substring(0, 10);
  }
  loadHrUserCalendar();
};

window.openMeetingForHrCalUser = function() {
  openMeetingModal('individual');
  const preIds = [...new Set([Number(state.user?.id), Number(hrCalState.selectedUserId)].filter(Boolean))];
  renderAvatarChipCheckboxes('mt-users-checkboxes', 'mt_user_ids', preIds);
  updateMeetingNextSlotPreview();
};

window.bookHrCalSlot = function(dateStr, startHour) {
  bookAvailableSlot(hrCalState.selectedUserId, dateStr, startHour);
};

window.loadHrUserCalendar = async function() {
  const thead = document.getElementById('hr-cal-grid-thead');
  const tbody = document.getElementById('hr-cal-grid-tbody');
  const dailyWrap = document.getElementById('hr-cal-daily-wrap');
  const monthGrid = document.getElementById('hr-cal-monthly-grid');
  const yearWrap = document.getElementById('hr-cal-yearly-wrap');
  const uid = hrCalState.selectedUserId || state.user?.id;
  const anchor = hrCalState.anchorDate || localDateStr(new Date());
  const view = hrCalState.view || 'weekly';

  if (view === 'daily' && dailyWrap) dailyWrap.innerHTML = `<div class="py-10 text-center text-slate-400 text-xs">Loading daily schedule...</div>`;
  if (view === 'weekly' && tbody) tbody.innerHTML = `<tr><td colspan="8" class="py-10 text-center text-slate-400">Loading weekly calendar...</td></tr>`;
  if (view === 'monthly' && monthGrid) monthGrid.innerHTML = `<div class="col-span-7 py-10 text-center text-slate-400">Loading monthly calendar...</div>`;
  if (view === 'yearly' && yearWrap) yearWrap.innerHTML = `<div class="col-span-full py-10 text-center text-slate-400">Loading yearly overview...</div>`;

  try {
    const res = await apiFetch(`/api/schedule/user-calendar?user_id=${encodeURIComponent(uid)}&view=${encodeURIComponent(view)}&anchor_date=${encodeURIComponent(anchor)}`);
    hrCalState.lastData = res;
    syncHrCalViewButtons();

    // Update User Profile Header & KPIs
    const u = res.user || {};
    const initials = (u.name || 'U').split(' ').map(p => p[0] || '').join('').substring(0, 2).toUpperCase();
    const avEl = document.getElementById('hr-cal-user-avatar');
    if (avEl) avEl.textContent = initials;
    const nmEl = document.getElementById('hr-cal-user-name');
    if (nmEl) nmEl.textContent = u.name || 'Team Member';
    const mtEl = document.getElementById('hr-cal-user-meta');
    if (mtEl) mtEl.textContent = `${u.role || 'Member'}${u.email ? ' • ' + u.email : ''}`;
    const wlEl = document.getElementById('hr-cal-week-label');
    if (wlEl) {
      if (view === 'yearly') wlEl.textContent = `Full Year ${res.year}`;
      else if (view === 'monthly') {
        const d = new Date(res.weekStart + 'T12:00:00Z');
        wlEl.textContent = d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      } else if (view === 'daily') {
        const d = new Date(res.weekStart + 'T12:00:00Z');
        wlEl.textContent = d.toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' });
      } else {
        wlEl.textContent = `${res.weekStart}  →  ${res.weekEnd}`;
      }
    }

    document.getElementById('hr-cal-breaks-btn')?.classList.toggle('hidden', !canManageBreaksOf(u.id));

    const s = res.summary || {};
    document.getElementById('hr-cal-kpi-meetings').textContent = s.totalMeetings || 0;
    document.getElementById('hr-cal-kpi-tasks').textContent = s.totalTasks || 0;
    document.getElementById('hr-cal-kpi-booked').textContent = `${s.bookedHours || 0}h`;
    document.getElementById('hr-cal-kpi-util').textContent = `${s.utilizationPct || 0}% utilized`;
    document.getElementById('hr-cal-kpi-free').textContent = `${s.freeHours || 0}h`;

    // ---- RENDER DAILY VIEW (Single-Day Full-Detail Hourly Timeline) ----
    if (view === 'daily' && dailyWrap) {
      const day = (res.days || [])[0];
      if (!day) {
        dailyWrap.innerHTML = `<div class="py-10 text-center text-slate-400 text-xs">No schedule data for this day.</div>`;
        return;
      }
      const toMins = (hhmm) => {
        const [h, m] = String(hhmm || '00:00').split(':').map(Number);
        return (h || 0) * 60 + (m || 0);
      };
      const bannerHtml = day.leave
        ? `<div class="px-5 py-3 bg-amber-50 dark:bg-amber-950/30 border-b border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs font-bold">🏖 Approved Leave: ${escapeHtml(day.leave.reason)}</div>`
        : (day.offInfo && day.offInfo.isOff
          ? `<div class="px-5 py-3 bg-purple-50 dark:bg-purple-950/30 border-b border-purple-200 dark:border-purple-800 text-purple-900 dark:text-purple-200 text-xs font-bold">🏖 ${escapeHtml(day.offInfo.label)} (Non-Working Day)</div>`
          : '');
      const dueTasksHtml = (day.allDayTasks || []).length > 0 ? `
        <div class="px-5 py-3 bg-slate-50/80 dark:bg-slate-900/40 border-b border-slate-200 dark:border-slate-700 space-y-1.5">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-500">📋 All-Day Due Tasks (${day.allDayTasks.length})</div>
          <div class="flex flex-wrap gap-1.5">
            ${day.allDayTasks.map(t => `
              <button type="button" onclick="openDiscussionModal('task', ${t.id})"
                class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 hover:border-blue-500 text-xs font-semibold text-slate-800 dark:text-slate-200">
                📋 ${escapeHtml(t.title)} ${t.project_title ? `<span class="text-slate-400 font-normal">(${escapeHtml(t.project_title)})</span>` : ''}
              </button>
            `).join('')}
          </div>
        </div>
      ` : '';

      const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
      const rowsHtml = hours.map(hr => {
        const hrLabel = hr === 12 ? '12:00 PM' : (hr > 12 ? `${hr - 12}:00 PM` : `${hr}:00 AM`);
        const slotStart = hr * 60;
        const slotEnd = (hr + 1) * 60;
        const overlapping = (day.blocks || []).filter(b => toMins(b.start_time) < slotEnd && toMins(b.end_time) > slotStart);

        if (overlapping.length === 0) {
          return `
            <div class="flex items-center gap-4 px-5 py-2.5 border-b border-slate-100 dark:border-slate-700/70 hover:bg-slate-50/50 dark:hover:bg-slate-700/20">
              <div class="w-20 shrink-0 font-mono text-xs font-bold text-slate-500">${hrLabel}</div>
              <button type="button" onclick="bookHrCalSlot('${day.date}', ${hr})"
                class="flex-1 text-left px-3.5 py-2 rounded-xl bg-emerald-50/60 hover:bg-emerald-100 dark:bg-emerald-950/20 dark:hover:bg-emerald-900/40 border border-dashed border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center justify-between transition">
                <span>🟢 Free Slot (${hrLabel})</span>
                <span class="font-bold text-[11px]">+ Book Meeting</span>
              </button>
            </div>
          `;
        }

        return `
          <div class="flex items-start gap-4 px-5 py-2.5 border-b border-slate-100 dark:border-slate-700/70">
            <div class="w-20 shrink-0 font-mono text-xs font-bold text-slate-500 pt-2">${hrLabel}</div>
            <div class="flex-1 grid grid-cols-1 md:grid-cols-2 gap-2">
              ${overlapping.map(b => {
                if (b.type === 'break') return renderHrBreakBlock(b, day.date, 'daily');
                const isM = b.type === 'meeting';
                return `
                  <button type="button" onclick="${isM ? `openMeetingMomModal(${b.id})` : `openDiscussionModal('task', ${b.id})`}"
                    class="text-left px-3.5 py-2.5 rounded-xl text-white shadow-xs transition ${isM ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700'}">
                    <div class="flex items-center justify-between gap-2">
                      <span class="font-bold text-xs truncate">${isM ? '📅' : '🕒'} ${escapeHtml(b.title)}</span>
                      <span class="text-[10px] font-mono opacity-90 shrink-0">${formatTime12h(b.start_time)} – ${formatTime12h(b.end_time)}</span>
                    </div>
                    ${b.subtitle ? `<div class="text-[11px] opacity-85 mt-0.5 truncate">${escapeHtml(b.subtitle)}${!isM && b.completion !== undefined ? ` • ${b.completion}% done` : ''}</div>` : ''}
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        `;
      }).join('');

      dailyWrap.innerHTML = bannerHtml + dueTasksHtml + `<div class="divide-y divide-slate-100 dark:divide-slate-700">${rowsHtml}</div>`;
      return;
    }

    // ---- RENDER YEARLY VIEW (12 Monthly Cards) ----
    if (view === 'yearly' && yearWrap) {
      const months = res.months || [];
      yearWrap.innerHTML = months.map(mo => {
        const barColor = mo.utilizationPct >= 80 ? 'bg-red-500' : (mo.utilizationPct >= 45 ? 'bg-blue-600' : 'bg-emerald-500');
        const hasActivity = (mo.meetings + mo.tasks + mo.dueTasks) > 0;
        return `
          <button type="button" onclick="drillHrCalToMonth('${mo.month}')"
            class="text-left p-4 rounded-xl bg-white dark:bg-slate-800 border ${hasActivity ? 'border-slate-200 dark:border-slate-700 hover:border-blue-500' : 'border-slate-200/70 dark:border-slate-700/60 opacity-85 hover:opacity-100 hover:border-blue-400'} shadow-sm transition space-y-3">
            <div class="flex items-center justify-between">
              <span class="text-sm font-bold text-slate-900 dark:text-white">${mo.name}</span>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${hasActivity ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-slate-100 text-slate-500'}">${mo.utilizationPct}% busy</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-700 overflow-hidden">
              <div class="h-full ${barColor}" style="width:${mo.utilizationPct}%"></div>
            </div>
            <div class="grid grid-cols-3 gap-1.5 text-center text-[10px]">
              <div class="p-1.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30">
                <div class="font-extrabold text-emerald-700 dark:text-emerald-300 text-xs">${mo.meetings}</div>
                <div class="text-slate-500">Meetings</div>
              </div>
              <div class="p-1.5 rounded-lg bg-blue-50/70 dark:bg-blue-950/30">
                <div class="font-extrabold text-blue-700 dark:text-blue-300 text-xs">${mo.tasks}</div>
                <div class="text-slate-500">Tasks</div>
              </div>
              <div class="p-1.5 rounded-lg bg-slate-50 dark:bg-slate-900">
                <div class="font-extrabold text-slate-800 dark:text-white text-xs">${mo.bookedHours}h</div>
                <div class="text-slate-500">Booked</div>
              </div>
            </div>
            <div class="flex items-center justify-between text-[10px] text-slate-500 pt-1 border-t border-slate-100 dark:border-slate-700">
              <span>Free: <strong class="text-emerald-600">${mo.freeHours}h</strong></span>
              <span>${mo.leaveDays ? `🏖 ${mo.leaveDays}d Leave` : ''}${mo.holidays ? ` • ${mo.holidays}d Hol` : ''}</span>
            </div>
          </button>
        `;
      }).join('');
      return;
    }

    // ---- RENDER MONTHLY VIEW (7-Column Calendar Grid) ----
    if (view === 'monthly' && monthGrid) {
      const days = res.days || [];
      if (days.length === 0) {
        monthGrid.innerHTML = `<div class="col-span-7 py-8 text-center text-slate-400">No data for this month.</div>`;
        return;
      }
      const firstDow = new Date(days[0].date + 'T12:00:00Z').getUTCDay();
      const offset = (firstDow + 6) % 7; // Mon=0..Sun=6
      let html = '';
      for (let i = 0; i < offset; i++) {
        html += `<div class="min-h-[105px] rounded-xl bg-slate-50/50 dark:bg-slate-900/20"></div>`;
      }
      days.forEach(day => {
        const dayNum = Number(day.date.split('-')[2]);
        const breaks = (day.blocks || []).filter(b => b.type === 'break');
        const blocks = (day.blocks || []).filter(b => b.type !== 'break');
        const allDay = day.allDayTasks || [];
        const isEmpty = blocks.length === 0 && allDay.length === 0;
        let cardCls = 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 hover:border-blue-400';
        if (day.leave) cardCls = 'bg-amber-50/60 dark:bg-amber-950/20 border-amber-300 dark:border-amber-800';
        else if (day.offInfo && day.offInfo.isOff) cardCls = 'bg-purple-50/50 dark:bg-purple-950/20 border-purple-200 dark:border-purple-800';
        else if (day.isToday) cardCls = 'bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-400 ring-1 ring-emerald-300';

        const previewItems = [
          ...blocks.slice(0, 3).map(b => `
            <div class="px-1.5 py-0.5 rounded text-[9px] font-bold truncate ${b.type === 'meeting' ? 'bg-emerald-600 text-white' : 'bg-blue-600 text-white'}">
              ${b.type === 'meeting' ? '📅' : '🕒'} ${formatTime12h(b.start_time)} ${escapeHtml(b.title)}
            </div>
          `),
          ...allDay.slice(0, Math.max(0, 3 - blocks.length)).map(t => `
            <div class="px-1.5 py-0.5 rounded text-[9px] font-semibold truncate bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200">
              📋 ${escapeHtml(t.title)}
            </div>
          `)
        ];
        const extraCount = (blocks.length + allDay.length) - previewItems.length;

        html += `
          <div onclick="drillHrCalToWeek('${day.date}')"
            class="cursor-pointer min-h-[110px] p-2 rounded-xl border transition flex flex-col justify-between ${cardCls}">
            <div>
              <div class="flex items-center justify-between gap-1 mb-1">
                <span class="text-xs font-extrabold ${day.isToday ? 'px-1.5 py-0.2 rounded-full bg-emerald-600 text-white' : 'text-slate-700 dark:text-slate-200'}">${dayNum}</span>
                ${day.bookedHours > 0
                  ? `<span class="text-[9px] font-bold px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">${day.bookedHours}h</span>`
                  : (!day.leave && !(day.offInfo && day.offInfo.isOff) ? `<span class="text-[9px] font-semibold text-emerald-600">Free</span>` : '')
                }
              </div>
              ${day.leave ? `<div class="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[9px] font-bold truncate mb-1">🏖 On Leave</div>` : ''}
              ${!day.leave && day.offInfo && day.offInfo.isOff ? `<div class="px-1.5 py-0.5 rounded bg-purple-600 text-white text-[9px] font-bold truncate mb-1">🏖 ${escapeHtml(day.offInfo.label)}</div>` : ''}
              <div class="space-y-1">
                ${previewItems.join('')}
                ${extraCount > 0 ? `<div class="text-[9px] font-bold text-blue-600 pl-1">+${extraCount} more</div>` : ''}
                ${breaks.length ? `<div class="text-[9px] font-semibold text-slate-500 dark:text-slate-400 truncate" title="${escapeHtml(breaks.map(b => `${b.title} (${formatTime12h(b.start_time)} – ${formatTime12h(b.end_time)})`).join(', '))}">☕ ${breaks.map(b => `${formatTime12h(b.start_time)} ${escapeHtml(b.title)}`).join(', ')}</div>` : ''}
                ${isEmpty && !breaks.length && !day.leave && !(day.offInfo && day.offInfo.isOff) ? `<div class="text-[9px] text-slate-400 italic pt-1">All day available</div>` : ''}
              </div>
            </div>
          </div>
        `;
      });
      monthGrid.innerHTML = html;
      return;
    }

    // ---- RENDER WEEKLY VIEW (7-Day Hourly Grid) ----
    if (!thead || !tbody) return;
    const days = res.days || [];
    const formatDayHdr = (dStr) => {
      const d = new Date(dStr + 'T12:00:00Z');
      return {
        weekday: d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }),
        dayNum: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })
      };
    };

    thead.innerHTML = `
      <tr class="border-b border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-900/60">
        <th class="py-3 px-3 w-20 text-[10px] font-bold uppercase text-slate-400 sticky left-0 bg-slate-50 dark:bg-slate-900 z-10">Time (UAE)</th>
        ${days.map(day => {
          const { weekday, dayNum } = formatDayHdr(day.date);
          let hdrCls = 'text-slate-700 dark:text-slate-200';
          let tagHtml = '';
          if (day.leave) {
            hdrCls = 'bg-amber-50/80 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200';
            tagHtml = `<div class="mt-1 px-1.5 py-0.5 rounded bg-amber-500 text-white text-[9px] font-bold truncate">🏖 On Leave</div>`;
          } else if (day.offInfo && day.offInfo.isOff) {
            hdrCls = 'bg-purple-50/70 dark:bg-purple-950/30 text-purple-900 dark:text-purple-200';
            tagHtml = `<div class="mt-1 px-1.5 py-0.5 rounded bg-purple-600 text-white text-[9px] font-bold truncate">🏖 ${escapeHtml(day.offInfo.label)}</div>`;
          } else if (day.isToday) {
            hdrCls = 'bg-emerald-50/80 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200';
            tagHtml = `<div class="mt-1 inline-block px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[9px] font-bold">TODAY</div>`;
          }
          return `
            <th class="py-2.5 px-2 text-center border-l border-slate-200/80 dark:border-slate-700 min-w-[125px] ${hdrCls}">
              <div class="text-[10px] font-bold uppercase opacity-75">${weekday}</div>
              <div class="text-xs font-extrabold">${dayNum}</div>
              ${tagHtml}
            </th>
          `;
        }).join('')}
      </tr>
    `;

    const hasAnyAllDay = days.some(d => (d.allDayTasks || []).length > 0);
    const allDayRowHtml = hasAnyAllDay ? `
      <tr class="bg-slate-50/50 dark:bg-slate-900/30">
        <td class="py-2 px-3 text-[10px] font-bold uppercase text-slate-400 sticky left-0 bg-slate-50 dark:bg-slate-900 z-10 border-r border-slate-200 dark:border-slate-700">Due Tasks</td>
        ${days.map(day => `
          <td class="p-1.5 border-l border-slate-200/80 dark:border-slate-700 align-top space-y-1">
            ${(day.allDayTasks || []).map(t => `
              <button type="button" onclick="openDiscussionModal('task', ${t.id})"
                class="w-full text-left px-2 py-1 rounded-md bg-slate-100 hover:bg-blue-50 dark:bg-slate-800 border border-slate-300/80 dark:border-slate-600 text-[10px] font-semibold text-slate-800 dark:text-slate-200 truncate">
                📋 ${escapeHtml(t.title)}
              </button>
            `).join('') || '<span class="text-[10px] text-slate-300">—</span>'}
          </td>
        `).join('')}
      </tr>
    ` : '';

    const toMins = (hhmm) => {
      const [h, m] = String(hhmm || '00:00').split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };

    const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
    const hourRowsHtml = hours.map(hr => {
      const hrLabel = hr === 12 ? '12:00 PM' : (hr > 12 ? `${hr - 12}:00 PM` : `${hr}:00 AM`);
      const slotStart = hr * 60;
      const slotEnd = (hr + 1) * 60;

      return `
        <tr>
          <td class="py-2.5 px-3 font-mono text-[11px] font-bold text-slate-500 sticky left-0 bg-white dark:bg-slate-800 z-10 border-r border-slate-200 dark:border-slate-700 whitespace-nowrap">${hrLabel}</td>
          ${days.map(day => {
            if (day.leave) {
              return `<td class="p-1.5 border-l border-slate-200/70 dark:border-slate-700 bg-amber-50/40 dark:bg-amber-950/15 text-center text-[10px] text-amber-700/70 font-semibold">On Leave</td>`;
            }
            if (day.offInfo && day.offInfo.isOff) {
              return `<td class="p-1.5 border-l border-slate-200/70 dark:border-slate-700 bg-purple-50/35 dark:bg-purple-950/15 text-center text-[10px] text-purple-600/70 font-semibold">Off Day</td>`;
            }

            const overlapping = (day.blocks || []).filter(b => toMins(b.start_time) < slotEnd && toMins(b.end_time) > slotStart);
            if (overlapping.length === 0) {
              return `
                <td class="p-1.5 border-l border-slate-200/70 dark:border-slate-700 align-middle">
                  <button type="button" onclick="bookHrCalSlot('${day.date}', ${hr})"
                    title="Free on ${day.date} at ${hrLabel} • Click to book for ${escapeHtml(u.name)}"
                    class="w-full py-2.5 rounded-lg bg-emerald-50/60 hover:bg-emerald-100 dark:bg-emerald-950/20 dark:hover:bg-emerald-900/40 border border-dashed border-emerald-300/80 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold transition group">
                    <span class="group-hover:hidden">Free</span>
                    <span class="hidden group-hover:inline font-bold">+ Book Slot</span>
                  </button>
                </td>
              `;
            }

            return `
              <td class="p-1.5 border-l border-slate-200/70 dark:border-slate-700 align-top space-y-1">
                ${overlapping.map(b => {
                  if (b.type === 'break') return renderHrBreakBlock(b, day.date, 'weekly');
                  const isMeeting = b.type === 'meeting';
                  const cardCls = isMeeting
                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
                    : 'bg-blue-600 hover:bg-blue-700 text-white shadow-xs';
                  const clickFn = isMeeting
                    ? `openMeetingMomModal(${b.id})`
                    : `openDiscussionModal('task', ${b.id})`;
                  return `
                    <button type="button" onclick="${clickFn}"
                      title="${escapeHtml(b.title)} (${formatTime12h(b.start_time)} – ${formatTime12h(b.end_time)})"
                      class="w-full text-left px-2 py-1.5 rounded-lg transition ${cardCls}">
                      <div class="font-bold text-[10px] leading-tight truncate">${isMeeting ? '📅' : '🕒'} ${escapeHtml(b.title)}</div>
                      <div class="text-[9px] opacity-90 font-mono mt-0.5 truncate">${formatTime12h(b.start_time)}–${formatTime12h(b.end_time)}</div>
                      ${b.subtitle ? `<div class="text-[9px] opacity-80 truncate">${escapeHtml(b.subtitle)}</div>` : ''}
                    </button>
                  `;
                }).join('')}
              </td>
            `;
          }).join('')}
        </tr>
      `;
    }).join('');

    tbody.innerHTML = allDayRowHtml + hourRowsHtml;
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-8 text-center text-red-500">${escapeHtml(err.message)}</td></tr>`;
  }
};

// ============================================================================
// TEAM MEMBER BREAK TIMES (User form, Breaks modal & calendar display)
// ============================================================================
const BREAK_WEEKDAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
let breaksByWeek = {};
let userModalBreaksReady = false;
let userModalBreaksRequest = 0;
let breaksModalRequest = 0;
let breaksModalItems = [];
let editingBreakId = null;
let breaksModalDate = '';

function canManageTeamBreaks() {
  return Boolean(state.user?.isAdminOrHasAllDataAccess) || userHasAnyPermission('edit_users');
}

function canManageBreaksOf(userId) {
  return Number(userId) === Number(state.user?.id) || canManageTeamBreaks();
}

// Default days for a new weekly break: every day that isn't a company weekly off-day
function defaultBreakWeekdays() {
  const off = (state.meta?.holidayCalendar?.weekly_off_days || [0]).map(Number);
  return BREAK_WEEKDAYS.map(([d]) => d).filter(d => !off.includes(d));
}

function clearBreakCaches() {
  breaksByWeek = {};
  Object.keys(mtModalAvailCache).forEach(k => delete mtModalAvailCache[k]);
}

function breakWeekdayPickerHtml(selected) {
  return BREAK_WEEKDAYS.map(([d, name]) => `
    <label class="cursor-pointer">
      <input type="checkbox" value="${d}" ${selected.includes(d) ? 'checked' : ''} class="brk-day peer sr-only" />
      <span class="inline-block px-2 py-1 rounded-md border text-[10px] font-semibold border-slate-300 dark:border-slate-600 text-slate-500 peer-checked:bg-blue-600 peer-checked:text-white peer-checked:border-blue-600 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-400">${name}</span>
    </label>
  `).join('');
}

function readBreakWeekdays(container) {
  return Array.from(container.querySelectorAll('.brk-day:checked')).map(cb => Number(cb.value));
}

function validateBreakDraft(b) {
  const name = b.label || 'Break';
  if (!b.start_time || !b.end_time) return `${name}: enter a start and end time.`;
  if (b.end_time <= b.start_time) return `${name}: end time must be after start time.`;
  if (b.kind === 'once' ? !b.date : !b.weekdays.length) return `${name}: choose ${b.kind === 'once' ? 'a date' : 'at least one day'}.`;
  return '';
}

// ---- Break rows inside the Add / Edit Member form ----
window.addUserBreakRow = function(b = null) {
  const list = document.getElementById('usr-breaks-list');
  list.querySelector('[data-empty]')?.remove();
  const inp = 'px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600';
  const row = document.createElement('div');
  row.className = 'usr-break-row p-2.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 space-y-2';
  row.innerHTML = `
    <div class="flex flex-wrap items-center gap-2">
      <input type="text" maxlength="60" aria-label="Break name" class="brk-label flex-1 min-w-[90px] ${inp}" value="${escapeHtml(b ? b.label : 'Lunch')}" />
      <input type="time" aria-label="Break start time" class="brk-start ${inp}" value="${b ? b.start_time : '13:00'}" />
      <span class="text-slate-400">to</span>
      <input type="time" aria-label="Break end time" class="brk-end ${inp}" value="${b ? b.end_time : '14:00'}" />
      <button type="button" aria-label="Remove break" title="Remove break" onclick="removeUserBreakRow(this)" class="px-2 py-1 rounded text-slate-400 hover:text-red-600">🗑</button>
    </div>
    <div class="flex flex-wrap gap-1">${breakWeekdayPickerHtml(b ? (b.weekdays || []).map(Number) : defaultBreakWeekdays())}</div>
  `;
  list.appendChild(row);
};

window.removeUserBreakRow = function(btn) {
  btn.closest('.usr-break-row').remove();
  showEmptyUserBreaks();
};

function showEmptyUserBreaks() {
  const list = document.getElementById('usr-breaks-list');
  if (!list.querySelector('.usr-break-row')) {
    list.innerHTML = '<p data-empty class="text-slate-400">No regular breaks added.</p>';
  }
}

function readUserBreakRows() {
  return Array.from(document.querySelectorAll('#usr-breaks-list .usr-break-row')).map(row => ({
    kind: 'recurring',
    label: row.querySelector('.brk-label').value.trim(),
    start_time: row.querySelector('.brk-start').value,
    end_time: row.querySelector('.brk-end').value,
    weekdays: readBreakWeekdays(row)
  }));
}

async function loadUserModalBreaks(userId) {
  const reqId = ++userModalBreaksRequest;
  const list = document.getElementById('usr-breaks-list');
  const addBtn = document.getElementById('usr-add-break-btn');
  userModalBreaksReady = !userId;
  addBtn.classList.toggle('hidden', !userModalBreaksReady);
  list.innerHTML = '';
  if (!userId) {
    showEmptyUserBreaks();
    return;
  }
  list.innerHTML = '<p data-empty class="text-slate-400">Loading breaks...</p>';
  try {
    const res = await apiFetch(`/api/breaks?user_id=${encodeURIComponent(userId)}`);
    if (reqId !== userModalBreaksRequest) return; // another member was opened meanwhile
    list.innerHTML = '';
    res.breaks.filter(b => b.kind === 'recurring').forEach(b => addUserBreakRow(b));
    showEmptyUserBreaks();
    userModalBreaksReady = true;
    addBtn.classList.remove('hidden');
  } catch (err) {
    if (reqId !== userModalBreaksRequest) return;
    list.innerHTML = `<p data-empty class="text-red-600">Could not load breaks (${escapeHtml(err.message)}). Saving will leave them unchanged.</p>`;
  }
}

// ---- Breaks modal (manual breaks from the calendars) ----
window.openBreaksModal = function(userId = null, dateStr = null) {
  const targetId = Number(userId || state.user?.id);
  const isManager = canManageTeamBreaks();
  const today = getUaeNow().dateStr;
  document.getElementById('breaks-modal').classList.remove('hidden');
  document.getElementById('brk-user-wrap').classList.toggle('hidden', !isManager);
  document.getElementById('brk-user').innerHTML = (state.meta?.users || [])
    .filter(u => isManager || Number(u.id) === targetId)
    .map(u => `<option value="${u.id}" ${Number(u.id) === targetId ? 'selected' : ''}>${escapeHtml(`${u.first_name} ${u.last_name || ''}`.trim())}</option>`)
    .join('');
  breaksModalDate = dateStr && dateStr > today ? dateStr : today;
  document.getElementById('brk-date').min = today;
  cancelBreakEdit();
  loadBreaksModalList();
};

// Puts the form back to "Add a Break"
window.cancelBreakEdit = function() {
  document.getElementById('break-form').reset();
  document.getElementById('brk-date').value = breaksModalDate;
  document.getElementById('brk-weekdays').innerHTML = breakWeekdayPickerHtml(defaultBreakWeekdays());
  setBreakFormMode(null);
  syncBreakKind();
};

window.startBreakEdit = function(id) {
  const b = breaksModalItems.find(x => x.id === id);
  if (!b) return;
  document.getElementById('brk-label').value = b.label;
  document.getElementById('brk-kind').value = b.kind;
  document.getElementById('brk-start').value = b.start_time;
  document.getElementById('brk-end').value = b.end_time;
  document.getElementById('brk-date').value = b.date || breaksModalDate;
  document.getElementById('brk-weekdays').innerHTML = breakWeekdayPickerHtml(b.weekdays ? b.weekdays.map(Number) : defaultBreakWeekdays());
  setBreakFormMode(id);
  syncBreakKind();
  document.getElementById('break-form').scrollIntoView({ block: 'nearest' });
  document.getElementById('brk-label').focus();
};

function setBreakFormMode(id) {
  editingBreakId = id;
  document.getElementById('brk-form-title').textContent = id ? 'Edit Break' : 'Add a Break';
  document.getElementById('brk-submit').textContent = id ? 'Save Changes' : 'Add Break';
  document.getElementById('brk-cancel-edit').classList.toggle('hidden', !id);
  document.querySelectorAll('#brk-list [data-break-id]').forEach(row => {
    row.classList.toggle('ring-2', row.dataset.breakId === id);
    row.classList.toggle('ring-blue-400', row.dataset.breakId === id);
  });
}

window.closeBreaksModal = function() {
  document.getElementById('breaks-modal').classList.add('hidden');
};

window.syncBreakKind = function() {
  const once = document.getElementById('brk-kind').value === 'once';
  document.getElementById('brk-date-wrap').classList.toggle('hidden', !once);
  document.getElementById('brk-weekdays-wrap').classList.toggle('hidden', once);
};

window.loadBreaksModalList = async function() {
  const reqId = ++breaksModalRequest;
  const list = document.getElementById('brk-list');
  list.innerHTML = '<p class="text-slate-400">Loading breaks...</p>';
  try {
    const res = await apiFetch(`/api/breaks?user_id=${encodeURIComponent(document.getElementById('brk-user').value)}`);
    if (reqId !== breaksModalRequest) return;
    breaksModalItems = res.breaks;
    list.innerHTML = res.breaks.map(b => {
      const when = b.kind === 'once'
        ? new Date(b.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
        : `Every ${BREAK_WEEKDAYS.filter(([d]) => (b.weekdays || []).includes(d)).map(([, n]) => n).join(', ')}`;
      return `
        <div data-break-id="${escapeHtml(b.id)}" class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
          <div class="min-w-0">
            <div class="font-bold text-slate-800 dark:text-slate-100 truncate">☕ ${escapeHtml(b.label)}</div>
            <div class="text-[11px] text-slate-500">${formatTime12h(b.start_time)} – ${formatTime12h(b.end_time)} • ${when}</div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button type="button" onclick="startBreakEdit('${escapeHtml(b.id)}')" class="px-2 py-1 rounded text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40">Edit</button>
            <button type="button" onclick="deleteBreak('${escapeHtml(b.id)}')" class="px-2 py-1 rounded text-[11px] font-semibold text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40">Remove</button>
          </div>
        </div>
      `;
    }).join('') || '<p class="text-slate-400">No breaks added yet.</p>';
  } catch (err) {
    if (reqId !== breaksModalRequest) return;
    list.innerHTML = `<p class="text-red-600">${escapeHtml(err.message)}</p>`;
  }
};

// Redraws whichever calendar is open after a break was added or removed
function refreshAfterBreakChange() {
  clearBreakCaches();
  loadBreaksModalList();
  if (!document.getElementById('tab-hr-calendar')?.classList.contains('hidden')) loadHrUserCalendar();
  else if (state.meetingsTabMode === 'availability') loadTeamAvailability();
  else renderWeeklyMeetingsCalendar();
}

async function submitBreakForm(e) {
  e.preventDefault();
  const payload = {
    user_id: Number(document.getElementById('brk-user').value),
    kind: document.getElementById('brk-kind').value,
    label: document.getElementById('brk-label').value.trim(),
    start_time: document.getElementById('brk-start').value,
    end_time: document.getElementById('brk-end').value,
    date: document.getElementById('brk-date').value,
    weekdays: readBreakWeekdays(document.getElementById('brk-weekdays'))
  };
  const problem = validateBreakDraft(payload);
  if (problem) {
    showToast(problem, 'error');
    return;
  }
  const btn = document.getElementById('brk-submit');
  btn.disabled = true;
  try {
    const res = editingBreakId
      ? await apiFetch(`/api/breaks/${encodeURIComponent(editingBreakId)}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await apiFetch('/api/breaks', { method: 'POST', body: JSON.stringify(payload) });
    showToast(res.message);
    if (editingBreakId) cancelBreakEdit();
    else ['brk-label', 'brk-start', 'brk-end'].forEach(id => { document.getElementById(id).value = ''; });
    refreshAfterBreakChange();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

window.deleteBreak = async function(id) {
  if (!confirm('Remove this break?')) return;
  try {
    const res = await apiFetch(`/api/breaks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showToast(res.message);
    if (editingBreakId === id) cancelBreakEdit();
    refreshAfterBreakChange();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---- Calendar display ----
function renderHrBreakBlock(b, dateStr, view) {
  const time = `${formatTime12h(b.start_time)} – ${formatTime12h(b.end_time)}`;
  const canManage = canManageBreaksOf(hrCalState.selectedUserId);
  const attrs = canManage
    ? `onclick="openBreaksModal(${Number(hrCalState.selectedUserId)}, '${dateStr}')"`
    : 'disabled';
  const size = view === 'daily' ? 'px-3.5 py-2.5 rounded-xl text-xs' : 'w-full px-2 py-1.5 rounded-lg text-[10px]';
  return `
    <button type="button" ${attrs} title="${escapeHtml(b.title)} (${time})"
      class="text-left text-white bg-slate-500 ${canManage ? 'hover:bg-slate-600' : 'cursor-default'} transition ${size}">
      <div class="font-bold leading-tight truncate">☕ ${escapeHtml(b.title)}</div>
      <div class="text-[9px] opacity-90 font-mono mt-0.5 truncate">${time}</div>
    </button>
  `;
}

function renderDayBreaksSummary(items) {
  if (!items || !items.length) return '';
  return `
    <details class="rounded-lg bg-slate-100 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300">
      <summary class="px-2.5 py-2 cursor-pointer font-semibold">☕ ${items.length} break${items.length > 1 ? 's' : ''}</summary>
      <div class="px-2 pb-2 space-y-1">
        ${items.map(b => `<div><strong>${escapeHtml(b.user_name)}</strong><br>${escapeHtml(b.title)}, ${formatTimeRange(b.start_time, b.end_time)}</div>`).join('')}
      </div>
    </details>
  `;
}

// ============================================================================
// REAL-TIME NOTIFICATIONS, BELL DROPDOWN & CLICK REDIRECTS
// ============================================================================
window.loadNotifications = async function() {
  try {
    const res = await apiFetch('/api/notifications');
    const unread = Number(res.unreadCount || 0);
    const badge = document.getElementById('notif-unread-badge');
    if (unread > 0) {
      badge.textContent = unread > 99 ? '99+' : unread;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    const listEl = document.getElementById('notif-list-container');
    const items = res.notifications || [];
    if (items.length === 0) {
      listEl.innerHTML = `<p class="py-8 text-center text-slate-400">No notifications yet.</p>`;
      return;
    }

    listEl.innerHTML = items.map(n => {
      const isUnread = !n.read_at;
      const cleanMsg = stripHtml(n.message);
      const isMention = String(n.type).includes('mention') || n.action === 'mentioned';
      const iconBadge = isMention
        ? `<span class="px-1.5 py-0.5 rounded bg-blue-600 text-white text-[9px] font-bold">@TAG</span>`
        : `<span class="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300 text-[9px] font-semibold uppercase">${n.type}</span>`;

      return `
        <div onclick="handleNotificationClick(${n.id}, '${n.type}', ${n.type_id || 0})"
          class="p-3.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-700/50 transition flex items-start gap-3 ${isUnread ? 'bg-blue-50/40 dark:bg-blue-950/25' : ''}">
          <div class="w-2 h-2 rounded-full mt-1.5 shrink-0 ${isUnread ? 'bg-blue-600' : 'bg-transparent'}"></div>
          <div class="flex-1 min-w-0">
            <div class="flex items-center justify-between gap-2 mb-0.5">
              ${iconBadge}
              <span class="text-[10px] text-slate-400 font-mono">${String(n.created_at || '').substring(0, 16)}</span>
            </div>
            <div class="font-bold text-slate-900 dark:text-white text-xs truncate">${n.title || 'Notification'}</div>
            <p class="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-2 mt-0.5">${cleanMsg}</p>
          </div>
        </div>
      `;
    }).join('');
  } catch (e) {}
};

window.handleNotificationClick = async function(notificationId, type, typeId) {
  try {
    await apiFetch(`/api/notifications/${notificationId}/read`, { method: 'PUT' });
  } catch (e) {}

  document.getElementById('notif-dropdown').classList.add('hidden');
  await loadNotifications();

  const t = String(type || '').toLowerCase();
  if (t.includes('task') && Number(typeId) > 0) {
    switchTab('tasks');
    openDiscussionModal('task', Number(typeId));
  } else if (t.includes('project') && Number(typeId) > 0) {
    switchTab('projects');
    openProjectDetailModal(Number(typeId));
  } else if (t.includes('meeting')) {
    switchTab('meetings');
  } else {
    switchTab('overview');
  }
};

window.markAllNotificationsRead = async function() {
  try {
    await apiFetch('/api/notifications/read-all', { method: 'PUT' });
    await loadNotifications();
    showToast('All notifications marked as read');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ============================================================================
// UNIFIED TASK DETAILED VIEW MODAL (View Task + Subtasks + Timeline + Comments & @Tagging)
// ============================================================================
const selectedMentionUserIds = new Set();

window.openDiscussionModal = async function(type, entityId) {
  if (type === 'project') {
    return openProjectDetailModal(entityId);
  }

  selectedMentionUserIds.clear();
  const modal = document.getElementById('discussion-modal');
  modal.classList.remove('hidden');

  document.getElementById('disc-type').value = 'task';
  document.getElementById('disc-id').value = entityId;
  document.getElementById('disc-content').value = '';
  document.getElementById('disc-entity-badge').textContent = `VIEW TASK #${entityId}`;

  const entity = state.tasks.find(t => Number(t.id) === Number(entityId));
  document.getElementById('disc-title').textContent = entity ? entity.title : `Task #${entityId}`;
  document.getElementById('disc-time-slot-badge').innerHTML = entity ? formatTimeSlotBadge(entity.start_time, entity.end_time) : '';

  const assigneesStr = entity && entity.users?.length ? entity.users.map(u => `${u.first_name} ${u.last_name}`).join(', ') : 'Unassigned';
  document.getElementById('disc-subtitle-meta').textContent = entity
    ? `Project: ${entity.project_title || '—'} • Assigned: ${assigneesStr} • Priority: ${entity.priority_title || 'Normal'} • Due: ${formatDate(entity.due_date)}`
    : '';

  document.getElementById('disc-description-box').textContent = (entity && stripHtml(entity.description)) || 'No task description provided.';

  document.getElementById('disc-edit-entity-btn').onclick = () => {
    closeDiscussionModal();
    openTaskModal(entityId);
  };

  // Status quick switcher inside Task View modal
  const statusSelect = document.getElementById('disc-status-select');
  statusSelect.innerHTML = state.meta.statuses.map(s =>
    `<option value="${s.id}" ${entity && Number(s.id) === Number(entity.status_id) ? 'selected' : ''}>${s.title}</option>`
  ).join('');
  statusSelect.onchange = async () => {
    await quickUpdateTaskStatus(entityId, statusSelect.value);
    await loadTaskDetailSections(entityId);
    const updated = state.tasks.find(t => Number(t.id) === Number(entityId));
    if (updated) syncDiscCompletionControl(updated);
  };

  // Completion % quick switcher inside Task View modal
  const syncDiscCompletionControl = (taskObj) => {
    const pctSelect = document.getElementById('disc-completion-select');
    const pctBar = document.getElementById('disc-completion-bar');
    if (!pctSelect) return;
    const curPct = Number(taskObj?.completion_percentage || (String(taskObj?.status_title || '').toLowerCase().includes('complete') ? 100 : 0));
    const presets = [0, 10, 25, 50, 75, 90, 100];
    if (!presets.includes(curPct)) presets.push(curPct);
    presets.sort((a, b) => a - b);
    pctSelect.innerHTML = presets.map(v => `<option value="${v}" ${v === curPct ? 'selected' : ''}>${v}%</option>`).join('');
    if (pctBar) {
      pctBar.style.width = `${curPct}%`;
      pctBar.className = `h-full transition-all ${curPct === 100 ? 'bg-emerald-500' : (curPct >= 50 ? 'bg-blue-600' : 'bg-amber-500')}`;
    }
  };
  syncDiscCompletionControl(entity);
  const compSelEl = document.getElementById('disc-completion-select');
  if (compSelEl) {
    compSelEl.onchange = async () => {
      await quickUpdateTaskCompletion(entityId, compSelEl.value);
      const updated = state.tasks.find(t => Number(t.id) === Number(entityId));
      if (updated) {
        syncDiscCompletionControl(updated);
        statusSelect.value = String(updated.status_id);
      }
      await loadTaskDetailSections(entityId);
    };
  }

  // Populate Inline Subtask Form Dropdowns
  document.getElementById('subtask-title').value = '';
  document.getElementById('subtask-due-date').value = entity && entity.due_date ? String(entity.due_date).substring(0, 10) : new Date().toISOString().substring(0, 10);
  document.getElementById('subtask-status').innerHTML = state.meta.statuses.map(s =>
    `<option value="${s.id}">${s.title}</option>`
  ).join('');
  document.getElementById('subtask-priority').innerHTML = `<option value="0">Normal Priority</option>` +
    state.meta.priorities.map(p => `<option value="${p.id}">${p.title}</option>`).join('');

  const defaultAssignees = entity ? (entity.user_ids || []) : [];
  document.getElementById('subtask-users-checkboxes').innerHTML = state.meta.users.map(u => `
    <label class="flex items-center gap-1.5 px-2 py-1 rounded bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 cursor-pointer text-[11px]">
      <input type="checkbox" name="subtask_user_ids" value="${u.id}" ${defaultAssignees.includes(Number(u.id)) ? 'checked' : ''} class="rounded text-blue-600" />
      <span>${u.first_name}</span>
    </label>
  `).join('');

  // Render Tagging User Pills
  renderDiscussionTagPills();
  await loadTaskDetailSections(entityId);
};

async function loadTaskDetailSections(taskId) {
  await loadDiscussionComments('task', taskId);

  try {
    const res = await apiFetch(`/api/tasks/${taskId}/details`);
    const subtasks = res.subtasks || [];
    const timelines = res.timelines || [];

    const completedSubs = subtasks.filter(st => String(st.status_title).toLowerCase().includes('complete') || Number(st.completion_percentage) === 100).length;
    document.getElementById('disc-subtasks-count-badge').textContent = `${completedSubs} / ${subtasks.length} Done`;

    const subTbody = document.getElementById('disc-subtasks-tbody');
    if (subtasks.length === 0) {
      subTbody.innerHTML = `<tr><td colspan="6" class="py-4 text-center text-slate-400">No subtasks created yet. Add a subtask above!</td></tr>`;
    } else {
      subTbody.innerHTML = subtasks.map(st => {
        const statusOpts = state.meta.statuses.map(s =>
          `<option value="${s.id}" ${Number(s.id) === Number(st.status_id) ? 'selected' : ''}>${s.title}</option>`
        ).join('');
        const isDone = String(st.status_title).toLowerCase().includes('complete') || Number(st.completion_percentage) === 100;

        return `
          <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40">
            <td class="py-2 px-3 font-semibold ${isDone ? 'line-through text-slate-400' : 'text-slate-900 dark:text-white'}">
              ↳ ${st.title}
            </td>
            <td class="py-2 px-3 text-slate-600 dark:text-slate-300">${st.assignees || 'Unassigned'}</td>
            <td class="py-2 px-3"><span class="px-2 py-0.5 rounded text-[10px] border ${badgeClass(st.priority_color)}">${st.priority_title || 'Normal'}</span></td>
            <td class="py-2 px-3">
              <select onchange="quickUpdateTaskStatus(${st.id}, this.value).then(() => loadTaskDetailSections(${taskId}))"
                class="px-2 py-1 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-[11px] font-medium">
                ${statusOpts}
              </select>
            </td>
            <td class="py-2 px-3 font-mono">${formatDate(st.due_date)}</td>
            <td class="py-2 px-3 text-right space-x-1">
              <button onclick="openDiscussionModal('task', ${st.id})" class="px-2 py-0.5 rounded bg-blue-50 text-blue-700 text-[10px] font-semibold">View</button>
              <button onclick="deleteTask(${st.id}).then(() => loadTaskDetailSections(${taskId}))" class="px-2 py-0.5 rounded bg-red-50 text-red-600 text-[10px]">Del</button>
            </td>
          </tr>
        `;
      }).join('');
    }

    const tlEl = document.getElementById('disc-timeline-list');
    if (timelines.length === 0) {
      tlEl.innerHTML = `<p class="text-center py-6 text-slate-400">No status changes recorded for this task yet.</p>`;
    } else {
      tlEl.innerHTML = timelines.map(tl => `
        <div class="p-3 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-between">
          <div>
            <span class="text-slate-500">Status moved from</span>
            <strong class="mx-1 text-slate-700 dark:text-slate-300">${tl.previous_status || '-'}</strong>
            <span class="text-slate-500">to</span>
            <strong class="ml-1 px-2 py-0.5 rounded text-[11px] border ${badgeClass(tl.new_color)}">${tl.status}</strong>
          </div>
          <span class="text-slate-400 font-mono text-[10px]">${String(tl.changed_at || tl.created_at || '').substring(0, 16)}</span>
        </div>
      `).join('');
    }
  } catch (e) {}
}

function renderDiscussionTagPills() {
  const container = document.getElementById('disc-tag-users-pills');
  container.innerHTML = state.meta.users.map(u => {
    const isTagged = selectedMentionUserIds.has(Number(u.id));
    return `
      <button type="button" onclick="toggleDiscussionMention(${u.id}, '${u.first_name}')"
        class="px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${
          isTagged
            ? 'bg-blue-600 text-white border-blue-600'
            : 'bg-slate-100 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-blue-400'
        }">
        @${u.first_name} ${u.last_name || ''}
      </button>
    `;
  }).join('');
}

window.toggleDiscussionMention = function(userId, firstName) {
  const uid = Number(userId);
  const textarea = document.getElementById('disc-content');
  if (selectedMentionUserIds.has(uid)) {
    selectedMentionUserIds.delete(uid);
  } else {
    selectedMentionUserIds.add(uid);
    if (!textarea.value.includes(`@${firstName}`)) {
      textarea.value = `${textarea.value.trim()} @${firstName} `.trimStart();
    }
    textarea.focus();
  }
  renderDiscussionTagPills();
};

async function loadDiscussionComments(type, entityId) {
  const listEl = document.getElementById('disc-comments-list');
  listEl.innerHTML = `<p class="text-center py-4 text-slate-400">Loading discussion...</p>`;
  try {
    const res = await apiFetch(`/api/comments?type=${type}&id=${entityId}`);
    const comments = res.comments || [];
    if (comments.length === 0) {
      listEl.innerHTML = `<p class="text-center py-6 text-slate-400">No comments yet. Write a comment or @tag a team member below.</p>`;
      return;
    }

    listEl.innerHTML = comments.map(c => {
      const text = stripHtml(c.content).replace(/(@\w+)/g, '<strong class="text-blue-600 dark:text-blue-400">$1</strong>');
      const canDel = state.user?.isAdminOrHasAllDataAccess || Number(c.commenter_id) === Number(state.user?.id);
      return `
        <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
          <div class="flex items-center justify-between mb-1">
            <span class="font-bold text-slate-900 dark:text-white">${c.author_name || 'Team Member'}</span>
            <div class="flex items-center gap-2">
              <span class="text-[10px] font-mono text-slate-400">${String(c.created_at || '').substring(0, 16)}</span>
              ${canDel ? `<button onclick="deleteDiscussionComment(${c.id}, '${type}', ${entityId})" class="text-slate-400 hover:text-red-600 text-[10px]">Delete</button>` : ''}
            </div>
          </div>
          <p class="text-slate-700 dark:text-slate-200 leading-relaxed whitespace-pre-line">${text}</p>
        </div>
      `;
    }).join('');
    listEl.scrollTop = listEl.scrollHeight;
  } catch (err) {
    listEl.innerHTML = `<p class="text-red-500 text-center py-4">${err.message}</p>`;
  }
}

window.deleteDiscussionComment = async function(commentId, type, entityId) {
  try {
    await apiFetch(`/api/comments/${commentId}`, { method: 'DELETE' });
    await loadDiscussionComments(type, entityId);
    await loadAllData();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.closeDiscussionModal = function() {
  document.getElementById('discussion-modal').classList.add('hidden');
};

// ============================================================================
// EMAIL SETTINGS (SMTP) — ADMIN & SUPER ADMIN ONLY
// ============================================================================
window.loadEmailSettings = async function() {
  if (!state.user?.isStrictAdmin) return;
  try {
    const [res, waRes, gcalRes, aiRes, mdRes, ebRes] = await Promise.all([
      apiFetch('/api/email-settings'),
      apiFetch('/api/whatsapp-settings').catch(() => null),
      apiFetch('/api/google-calendar/settings').catch(() => null),
      apiFetch('/api/ai-settings').catch(() => null),
      apiFetch('/api/meeting-defaults').catch(() => null),
      apiFetch('/api/email-branding').catch(() => null)
    ]);
    const es = res.emailSettings || {};
    document.getElementById('es-smtp-host').value = es.smtp_host || '';
    document.getElementById('es-smtp-port').value = es.smtp_port || '587';
    document.getElementById('es-email').value = es.email || '';
    document.getElementById('es-password').value = es.password || '';
    document.getElementById('es-encryption').value = es.smtp_encryption || 'tls';
    document.getElementById('es-content-type').value = es.email_content_type || 'html';
    document.getElementById('es-test-recipient').value = state.user?.email || es.email || '';

    if (waRes && waRes.whatsappSettings) {
      const wa = waRes.whatsappSettings;
      document.getElementById('wa-enabled').checked = Boolean(wa.enabled);
      document.getElementById('wa-base-url').value = wa.base_url || 'https://wa.docman.ae';
      document.getElementById('wa-session-id').value = wa.session_id || '';
      document.getElementById('wa-api-key').value = wa.api_key || '';
      document.getElementById('wa-country-code').value = wa.default_country_code || '971';
      document.getElementById('wa-test-phone').value = state.user?.phone || '';
      const evMap = wa.events || {};
      document.querySelectorAll('input[name="wa_event"]').forEach(cb => {
        cb.checked = evMap[cb.value] !== undefined ? Boolean(evMap[cb.value]) : true;
      });
      const pill = document.getElementById('wa-status-pill');
      if (pill) {
        const activeEventsCount = Object.values(evMap).filter(Boolean).length;
        pill.textContent = wa.enabled ? `Active (${activeEventsCount}/8 triggers)` : 'Disabled';
        pill.className = wa.enabled
          ? 'px-2.5 py-1 rounded bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-semibold'
          : 'px-2.5 py-1 rounded bg-slate-100 text-slate-600 border border-slate-200 text-xs font-semibold';
      }
    }

    if (gcalRes && gcalRes.googleCalendarSettings) {
      const gc = gcalRes.googleCalendarSettings;
      const redEl = document.getElementById('gcal-redirect-uri');
      if (redEl) redEl.value = gc.redirect_uri || '';
      const cidEl = document.getElementById('gcal-client-id');
      if (cidEl) cidEl.value = gc.client_id || '';
      const csecEl = document.getElementById('gcal-client-secret');
      if (csecEl) csecEl.value = gc.client_secret || '';
      const calIdEl = document.getElementById('gcal-calendar-id');
      if (calIdEl) calIdEl.value = gc.calendar_id || 'primary';
      const enEl = document.getElementById('gcal-enabled');
      if (enEl) enEl.checked = Boolean(gc.enabled);
      const smEl = document.getElementById('gcal-sync-meetings');
      if (smEl) smEl.checked = gc.sync_meetings !== false;
      document.getElementById('gcal-sync-breaks').checked = gc.sync_breaks !== false;
      const showExtEl = document.getElementById('gcal-show-external');
      if (showExtEl) showExtEl.checked = gc.show_external_events !== false;
      const remExtEl = document.getElementById('gcal-remind-external');
      if (remExtEl) remExtEl.checked = gc.remind_external_events !== false;
      const remGuestEl = document.getElementById('gcal-remind-external-guests');
      if (remGuestEl) remGuestEl.checked = Boolean(gc.remind_external_guests);

      const gPill = document.getElementById('gcal-status-pill');
      if (gPill) {
        gPill.textContent = gc.connected ? `Connected (${gc.connected_email || 'Google'})` : 'Not Connected';
        gPill.className = gc.connected
          ? 'px-2.5 py-1 rounded bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-semibold'
          : 'px-2.5 py-1 rounded bg-slate-100 text-slate-600 border border-slate-200 text-xs font-semibold';
      }
      document.getElementById('gcal-share-btn')?.classList.toggle('hidden', !gc.connected);
      document.getElementById('gcal-sync-btn')?.classList.toggle('hidden', !gc.connected);
      document.getElementById('gcal-disconnect-btn')?.classList.toggle('hidden', !gc.connected);
    }

    if (aiRes && aiRes.aiSettings) {
      const ai = aiRes.aiSettings;
      aiCustomModelsDraft = Array.isArray(ai.custom_models)
        ? ai.custom_models.map(m => {
            const freeFlag = isAiModelFree(m);
            return { id: m.id, label: m.label || m.id, is_free: freeFlag, free: freeFlag };
          })
        : [];
      const enEl = document.getElementById('ai-enabled');
      if (enEl) enEl.checked = Boolean(ai.enabled);
      const fbEl = document.getElementById('ai-auto-fallback');
      if (fbEl) fbEl.checked = ai.auto_fallback_free !== false;
      const keyEl = document.getElementById('ai-api-key');
      if (keyEl) keyEl.value = ai.api_key || '';
      const urlEl = document.getElementById('ai-base-url');
      if (urlEl) urlEl.value = ai.base_url || 'https://openrouter.ai/api/v1/chat/completions';

      renderAiModelSelect('ai-model-select', aiCustomModelsDraft, ai.selected_model);
      renderAiModelCards(aiCustomModelsDraft, ai.selected_model);
      renderAiCustomModelsList();
      loadLiveOpenRouterFreeModels(false);
      // Guard against browser password-manager autofill populating the custom model input
      const cmIdEl = document.getElementById('ai-custom-model-id');
      if (cmIdEl && cmIdEl.value && cmIdEl.value.includes('@')) cmIdEl.value = '';

      const aiPill = document.getElementById('ai-status-pill');
      if (aiPill) {
        if (ai.enabled && ai.has_api_key) {
          aiPill.textContent = 'Active • OpenRouter Ready';
          aiPill.className = 'px-2.5 py-1 rounded bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-semibold';
        } else if (ai.has_api_key) {
          aiPill.textContent = 'Key Saved (Disabled)';
          aiPill.className = 'px-2.5 py-1 rounded bg-amber-100 text-amber-700 border border-amber-200 text-xs font-semibold';
        } else {
          aiPill.textContent = 'Not Configured';
          aiPill.className = 'px-2.5 py-1 rounded bg-slate-100 text-slate-600 border border-slate-200 text-xs font-semibold';
        }
      }
    }

    if (mdRes && mdRes.meetingDefaults) {
      const md = mdRes.meetingDefaults;
      state.meetingDefaults = md;
      const mMode = document.getElementById('md-default-mode');
      if (mMode) mMode.value = md.default_mode || 'on_location';
      const mLoc = document.getElementById('md-default-location');
      if (mLoc) mLoc.value = md.default_location || '';
      const mPhone = document.getElementById('md-default-phone');
      if (mPhone) mPhone.value = md.default_office_phone || '';
      const mOnline = document.getElementById('md-default-online');
      if (mOnline) mOnline.value = md.default_online_link || '';
      const mExLoc = document.getElementById('md-extra-locations');
      if (mExLoc) mExLoc.value = (md.extra_locations || []).join('\n');
      const mExPh = document.getElementById('md-extra-phones');
      if (mExPh) mExPh.value = (md.extra_phones || []).join('\n');

      const mdReady = Boolean(md.default_location || md.default_office_phone || md.default_online_link);
      const mdPill = document.getElementById('md-status-pill');
      if (mdPill) {
        mdPill.textContent = mdReady ? 'Configured • Auto-Fill Active' : 'Not Set';
        mdPill.className = mdReady
          ? 'px-2.5 py-1 rounded bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-semibold'
          : 'px-2.5 py-1 rounded bg-slate-100 text-slate-600 border border-slate-200 text-xs font-semibold';
      }
    }

    if (ebRes && ebRes.emailBranding) {
      const eb = ebRes.emailBranding;
      const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
      setVal('eb-brand-name', eb.brand_name || 'Docman');
      setVal('eb-logo-url', eb.logo_url !== undefined ? eb.logo_url : 'https://docman.ae/docman-logo-light.png');
      setVal('eb-header-bg', eb.header_bg || '#282319');
      setVal('eb-header-bg-picker', eb.header_bg || '#282319');
      setVal('eb-accent-color', eb.accent_color || '#e4ad16');
      setVal('eb-accent-picker', eb.accent_color || '#e4ad16');
      setVal('eb-footer-text', eb.footer_text || 'Docman • Dubai, UAE');
      setVal('eb-website-url', eb.website_url || 'https://docman.ae');
      updateEmailBrandLivePreview();
    }

    // Update live status dots on the Settings sub-tabs
    const setDot = (id, active) => {
      const dot = document.getElementById(id);
      if (!dot) return;
      dot.className = active
        ? 'w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-emerald-400/30'
        : 'w-2 h-2 rounded-full bg-slate-300 dark:bg-slate-600';
    };
    setDot('settings-dot-smtp', Boolean(es.smtp_host && es.email));
    setDot('settings-dot-whatsapp', Boolean(waRes?.whatsappSettings?.enabled));
    setDot('settings-dot-gcal', Boolean(gcalRes?.googleCalendarSettings?.connected));
    setDot('settings-dot-ai', Boolean(aiRes?.aiSettings?.enabled && aiRes?.aiSettings?.has_api_key));
    setDot('settings-dot-meeting-defaults', Boolean(mdRes?.meetingDefaults?.default_location || mdRes?.meetingDefaults?.default_office_phone || mdRes?.meetingDefaults?.default_online_link));
    setDot('settings-dot-branding', Boolean(ebRes?.emailBranding?.logo_url || ebRes?.emailBranding?.header_bg));
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.syncBrandColorInput = function(textId, hexVal) {
  const el = document.getElementById(textId);
  if (el) el.value = hexVal;
  updateEmailBrandLivePreview();
};

window.syncBrandColorPicker = function(pickerId, hexVal) {
  if (/^#[0-9a-fA-F]{6}$/.test(String(hexVal || '').trim())) {
    const el = document.getElementById(pickerId);
    if (el) el.value = hexVal.trim();
  }
  updateEmailBrandLivePreview();
};

window.applyEmailBrandPreset = function(headerBg, accentColor) {
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('eb-header-bg', headerBg);
  setVal('eb-header-bg-picker', headerBg);
  setVal('eb-accent-color', accentColor);
  setVal('eb-accent-picker', accentColor);
  updateEmailBrandLivePreview();
};

window.updateEmailBrandLivePreview = function() {
  const headerBg = document.getElementById('eb-header-bg')?.value.trim() || '#282319';
  const accent = document.getElementById('eb-accent-color')?.value.trim() || '#e4ad16';
  const logoUrl = document.getElementById('eb-logo-url')?.value.trim() || '';
  const footerText = document.getElementById('eb-footer-text')?.value.trim() || 'Docman • Dubai, UAE';
  const websiteUrl = document.getElementById('eb-website-url')?.value.trim() || '';

  const pHead = document.getElementById('eb-prev-header');
  if (pHead) {
    pHead.style.background = headerBg;
    pHead.style.borderBottom = `3px solid ${accent}`;
  }
  const pLogo = document.getElementById('eb-prev-logo');
  if (pLogo) {
    if (logoUrl) {
      pLogo.src = logoUrl;
      pLogo.style.display = 'block';
    } else {
      pLogo.style.display = 'none';
    }
  }
  const pBadge = document.getElementById('eb-prev-badge');
  if (pBadge) {
    pBadge.style.borderColor = accent;
    pBadge.style.color = accent;
  }
  const pCard = document.getElementById('eb-prev-card');
  if (pCard) pCard.style.borderLeft = `3px solid ${accent}`;
  const pCta = document.getElementById('eb-prev-cta');
  if (pCta) {
    pCta.style.background = headerBg;
    pCta.style.borderBottom = `2px solid ${accent}`;
  }
  const pFoot = document.getElementById('eb-prev-footer');
  if (pFoot) pFoot.textContent = footerText;
  const pSite = document.getElementById('eb-prev-site');
  if (pSite) pSite.textContent = websiteUrl.replace(/^https?:\/\//i, '').replace(/\/$/, '');
};

window.switchSettingsSubtab = function(subtab) {
  const valid = ['smtp', 'whatsapp', 'gcal', 'ai', 'meeting-defaults', 'branding'];
  const target = valid.includes(subtab) ? subtab : 'smtp';
  state.settingsSubtab = target;
  updatePageAddress();
  const activeColors = {
    smtp: 'bg-blue-600 text-white shadow-sm border border-blue-600',
    whatsapp: 'bg-emerald-600 text-white shadow-sm border border-emerald-600',
    gcal: 'bg-blue-600 text-white shadow-sm border border-blue-600',
    ai: 'bg-indigo-600 text-white shadow-sm border border-indigo-600',
    'meeting-defaults': 'bg-emerald-600 text-white shadow-sm border border-emerald-600',
    branding: 'bg-[#282319] text-[#e4ad16] shadow-sm border border-[#282319]'
  };
  const inactiveCls = 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700';

  valid.forEach(k => {
    const panel = document.getElementById(`settings-panel-${k}`);
    if (panel) panel.classList.toggle('hidden', k !== target);
    const btn = document.getElementById(`settings-tab-btn-${k}`);
    if (btn) {
      btn.className = `settings-subtab-btn px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition ${k === target ? activeColors[k] : inactiveCls}`;
    }
  });
};

// ============================================================================
// OPENROUTER AI SETTINGS & MONTHLY MoM COMPILER
// ============================================================================
let aiCustomModelsDraft = [];
let aiLiveFreeModelsCache = [];
let lastCompiledAiBrief = null;

function isAiModelFree(m) {
  if (!m) return false;
  const id = String(m.id || '').trim();
  return Boolean(m.is_free || m.free || id.endsWith(':free') || id === 'openrouter/free');
}

function renderAiModelCards(models, selectedId) {
  const grid = document.getElementById('ai-model-cards-grid');
  if (!grid) return;
  const list = Array.isArray(models) ? models : [];
  if (!list.length) {
    grid.innerHTML = `
      <div class="sm:col-span-2 lg:col-span-3 p-4 rounded-xl border border-dashed border-slate-300 dark:border-slate-600 bg-white/70 dark:bg-slate-800/60 text-center text-xs text-slate-500">
        No AI models configured yet. Click <strong>+ Add</strong> on any <strong>Live FREE ($0)</strong> model below, or add a custom model manually.
      </div>
    `;
    return;
  }
  const activeId = selectedId || document.getElementById('ai-model-select')?.value || (list[0]?.id || '');

  grid.innerHTML = list.map((m, idx) => {
    const isFree = isAiModelFree(m);
    const isSelected = m.id === activeId;
    const cardCls = isSelected
      ? (isFree
          ? 'bg-emerald-50/90 dark:bg-emerald-950/40 border-2 border-emerald-500 shadow-sm'
          : 'bg-indigo-50/90 dark:bg-indigo-950/40 border-2 border-indigo-500 shadow-sm')
      : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-indigo-300';
    return `
      <div onclick="selectAiModelCard('${escapeHtml(m.id).replace(/'/g, "\\'")}')"
        class="cursor-pointer text-left p-3 rounded-xl transition ${cardCls}">
        <div class="flex items-center justify-between gap-1.5 mb-1">
          <span class="font-bold text-slate-900 dark:text-white text-[11px] truncate">${escapeHtml(m.label || m.id)}</span>
          <span class="px-1.5 py-0.5 rounded text-[9px] font-bold shrink-0 ${isFree ? 'bg-emerald-100 text-emerald-800' : 'bg-blue-100 text-blue-700'}">
            ${isFree ? 'FREE $0' : 'PAID'}
          </span>
        </div>
        <div class="font-mono text-[10px] text-slate-400 truncate">${escapeHtml(m.id)}</div>
        <div class="mt-2 flex items-center justify-between gap-2">
          <span class="text-[10px] font-bold ${isSelected ? (isFree ? 'text-emerald-700 dark:text-emerald-300' : 'text-indigo-700 dark:text-indigo-300') : 'text-slate-400'}">
            ${isSelected ? '✓ Default Model' : 'Click to set default'}
          </span>
          <button type="button" onclick="event.stopPropagation(); removeCustomAiModel(${idx})"
            class="text-[10px] font-bold text-red-500 hover:text-red-700">
            Remove
          </button>
        </div>
      </div>
    `;
  }).join('');
}

window.selectAiModelCard = function(modelId) {
  const sel = document.getElementById('ai-model-select');
  if (sel) sel.value = modelId;
  renderAiModelCards(aiCustomModelsDraft, modelId);
};

window.syncAiModelCardSelection = function() {
  const sel = document.getElementById('ai-model-select');
  renderAiModelCards(aiCustomModelsDraft, sel?.value || '');
};

window.toggleAiKeyVisibility = function() {
  const inp = document.getElementById('ai-api-key');
  const btn = document.getElementById('btn-toggle-ai-key');
  if (!inp) return;
  if (inp.type === 'password') {
    inp.type = 'text';
    if (btn) btn.textContent = '🙈 Hide';
  } else {
    inp.type = 'password';
    if (btn) btn.textContent = '👁 Show';
  }
};

window.loadLiveOpenRouterFreeModels = async function(forceRefresh = false) {
  const listEl = document.getElementById('ai-live-free-list');
  const countEl = document.getElementById('ai-live-free-count');
  const btn = document.getElementById('btn-refresh-live-free');
  if (!listEl) return;
  if (!forceRefresh && aiLiveFreeModelsCache.length) {
    renderLiveOpenRouterFreeModels();
    return;
  }
  if (countEl) countEl.textContent = 'Loading...';
  if (btn) btn.disabled = true;
  listEl.innerHTML = `<div class="sm:col-span-2 py-4 text-center text-xs text-slate-500">⏳ Fetching live $0 FREE models from OpenRouter...</div>`;
  try {
    const res = await apiFetch(`/api/ai-settings/openrouter-free-models${forceRefresh ? '?refresh=1' : ''}`);
    aiLiveFreeModelsCache = Array.isArray(res.models) ? res.models : [];
    if (countEl) countEl.textContent = `${aiLiveFreeModelsCache.length} Live Free Models`;
    renderLiveOpenRouterFreeModels();
  } catch (err) {
    if (countEl) countEl.textContent = 'Offline';
    listEl.innerHTML = `<div class="sm:col-span-2 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs">${escapeHtml(err.message)}</div>`;
  } finally {
    if (btn) btn.disabled = false;
  }
};

window.renderLiveOpenRouterFreeModels = function() {
  const listEl = document.getElementById('ai-live-free-list');
  if (!listEl) return;
  const q = (document.getElementById('ai-live-free-search')?.value || '').trim().toLowerCase();
  const filtered = aiLiveFreeModelsCache.filter(m =>
    !q || String(m.label || '').toLowerCase().includes(q) || String(m.id || '').toLowerCase().includes(q)
  );
  if (!filtered.length) {
    listEl.innerHTML = `<div class="sm:col-span-2 py-4 text-center text-xs text-slate-400">No live free models match "${escapeHtml(q)}".</div>`;
    return;
  }
  const configuredIds = new Set(aiCustomModelsDraft.map(m => m.id));
  listEl.innerHTML = filtered.slice(0, 40).map(m => {
    const added = configuredIds.has(m.id);
    const ctxK = m.context_length ? `${Math.round(m.context_length / 1000)}K ctx` : '';
    return `
      <div class="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-white dark:bg-slate-800 border border-emerald-200/80 dark:border-slate-700">
        <div class="min-w-0">
          <div class="font-bold text-slate-900 dark:text-white text-[11px] truncate">${escapeHtml(m.label || m.id)}</div>
          <div class="font-mono text-[10px] text-slate-400 truncate">${escapeHtml(m.id)} ${ctxK ? `• ${ctxK}` : ''}</div>
        </div>
        ${added
          ? `<span class="px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-800 text-[10px] font-bold shrink-0">✓ Added</span>`
          : `<button type="button" onclick="addLiveFreeAiModel('${escapeHtml(m.id).replace(/'/g, "\\'")}')"
               class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold shrink-0">
               + Add
             </button>`}
      </div>
    `;
  }).join('');
};

window.addLiveFreeAiModel = function(modelId) {
  const found = aiLiveFreeModelsCache.find(m => m.id === modelId);
  if (!found) return;
  if (aiCustomModelsDraft.some(m => m.id === found.id)) {
    showToast('Already in your configured models.');
    return;
  }
  aiCustomModelsDraft.push({ id: found.id, label: found.label, is_free: true, free: true });
  const currentSel = document.getElementById('ai-model-select')?.value || found.id;
  const nextSel = aiCustomModelsDraft.length === 1 ? found.id : currentSel;
  renderAiModelSelect('ai-model-select', aiCustomModelsDraft, nextSel);
  renderAiModelCards(aiCustomModelsDraft, nextSel);
  renderAiCustomModelsList();
  renderLiveOpenRouterFreeModels();
  showToast(`Added "${found.label}"! Click "Save AI Settings" or "Save & Test Connection".`);
};

function renderAiModelSelect(selectId, models, selectedId) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const list = Array.isArray(models) ? models : [];
  const uniqueMap = new Map();
  list.forEach(m => {
    if (m && m.id && !uniqueMap.has(m.id)) uniqueMap.set(m.id, m);
  });
  const all = Array.from(uniqueMap.values());
  const freeModels = all.filter(m => isAiModelFree(m));
  const paidModels = all.filter(m => !isAiModelFree(m));

  let html = '';
  if (freeModels.length) {
    html += `<optgroup label="💚 Configured FREE Models ($0)">` +
      freeModels.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`).join('') +
      `</optgroup>`;
  }
  if (paidModels.length) {
    html += `<optgroup label="⚡ Configured Paid / Custom Models">` +
      paidModels.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`).join('') +
      `</optgroup>`;
  }
  if (!html) {
    html = `<option value="">No AI models configured yet</option>`;
  }
  sel.innerHTML = html;
  if (selectedId && uniqueMap.has(selectedId)) {
    sel.value = selectedId;
  } else if (sel.options.length > 0) {
    sel.selectedIndex = 0;
  }
}

function renderAiCustomModelsList() {
  const box = document.getElementById('ai-custom-models-list');
  if (!box) return;
  if (!aiCustomModelsDraft.length) {
    box.innerHTML = `<div class="text-[11px] text-slate-400 italic">No models configured yet. Add any live FREE ($0) model above or paste a custom model ID here.</div>`;
    return;
  }
  box.innerHTML = aiCustomModelsDraft.map((m, idx) => {
    const isFree = isAiModelFree(m);
    return `
      <div class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
        <div class="min-w-0">
          <span class="font-bold text-slate-800 dark:text-white">${escapeHtml(m.label || m.id)}</span>
          <span class="ml-1.5 font-mono text-[10px] text-slate-400">${escapeHtml(m.id)}</span>
          <span class="ml-1.5 px-1.5 py-0.5 rounded text-[9px] font-bold ${isFree ? 'bg-emerald-100 text-emerald-700' : 'bg-blue-100 text-blue-700'}">
            ${isFree ? 'FREE $0' : 'PAID'}
          </span>
        </div>
        <button type="button" onclick="removeCustomAiModel(${idx})" class="text-red-500 hover:text-red-700 font-bold text-[11px]">Remove</button>
      </div>
    `;
  }).join('');
}

window.addCustomAiModel = function() {
  const idEl = document.getElementById('ai-custom-model-id');
  const labelEl = document.getElementById('ai-custom-model-label');
  const freeEl = document.getElementById('ai-custom-model-free');
  const id = (idEl?.value || '').trim();
  if (!id || !id.includes('/')) {
    showToast('Enter a valid OpenRouter Model ID like qwen/qwen-2.5-72b-instruct', 'error');
    return;
  }
  const label = (labelEl?.value || '').trim() || id;
  const isFree = Boolean(freeEl?.checked) || id.endsWith(':free') || id === 'openrouter/free';
  if (aiCustomModelsDraft.some(m => m.id === id)) {
    showToast('This model is already in your configured list.', 'error');
    return;
  }
  aiCustomModelsDraft.push({ id, label, is_free: isFree, free: isFree });
  if (idEl) idEl.value = '';
  if (labelEl) labelEl.value = '';
  renderAiModelSelect('ai-model-select', aiCustomModelsDraft, id);
  renderAiModelCards(aiCustomModelsDraft, id);
  renderAiCustomModelsList();
  renderLiveOpenRouterFreeModels();
  showToast(`Added "${label}". Click "Save AI Settings" or "Save & Test Connection".`);
};

window.removeCustomAiModel = function(idx) {
  aiCustomModelsDraft.splice(idx, 1);
  const currentSel = document.getElementById('ai-model-select')?.value || '';
  const nextSel = aiCustomModelsDraft.some(m => m.id === currentSel) ? currentSel : (aiCustomModelsDraft[0]?.id || '');
  renderAiModelSelect('ai-model-select', aiCustomModelsDraft, nextSel);
  renderAiModelCards(aiCustomModelsDraft, nextSel);
  renderAiCustomModelsList();
  renderLiveOpenRouterFreeModels();
};

window.testOpenRouterAi = async function() {
  const btn = document.getElementById('btn-test-ai');
  const resBox = document.getElementById('ai-test-result');
  const orig = btn ? btn.innerHTML : '';
  try {
    if (btn) { btn.disabled = true; btn.innerHTML = '⏳ Saving & Testing OpenRouter...'; }
    if (resBox) {
      resBox.className = 'p-3 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-800 text-xs font-medium';
      resBox.textContent = '⏳ Saving your settings and pinging OpenRouter AI...';
      resBox.classList.remove('hidden');
    }

    // Save current form values first so testing works in 1 click without needing to click Save separately
    const savePayload = {
      enabled: document.getElementById('ai-enabled').checked,
      auto_fallback_free: document.getElementById('ai-auto-fallback').checked,
      api_key: document.getElementById('ai-api-key').value.trim(),
      base_url: document.getElementById('ai-base-url').value.trim() || 'https://openrouter.ai/api/v1/chat/completions',
      selected_model: document.getElementById('ai-model-select').value,
      custom_models: aiCustomModelsDraft
    };
    await apiFetch('/api/ai-settings', {
      method: 'PUT',
      body: JSON.stringify(savePayload)
    });

    const model = savePayload.selected_model || '';
    const res = await apiFetch('/api/ai-settings/test', {
      method: 'POST',
      body: JSON.stringify({ model })
    });
    if (resBox) {
      resBox.className = 'p-3 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-800 text-xs font-semibold';
      resBox.textContent = `✅ ${res.message || 'OpenRouter AI connected successfully! You can now compile Monthly MoM Briefs.'}`;
    }
    showToast(res.message || 'OpenRouter AI connected!');
    await loadEmailSettings();
  } catch (err) {
    if (resBox) {
      resBox.className = 'p-3 rounded-lg border border-red-200 bg-red-50 text-red-700 text-xs font-semibold';
      resBox.textContent = `❌ ${err.message}`;
    }
    showToast(err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
};

window.loadMonthlyAiBrief = async function(month) {
  if (aiChatActiveMonth && aiChatActiveMonth !== month) {
    clearMonthlyAiChat();
  }
  aiChatActiveMonth = month;
  try {
    const res = await apiFetch(`/api/meetings/monthly-report/ai-brief?month=${encodeURIComponent(month)}&workspace_id=${encodeURIComponent(state.selectedWorkspace)}`);
    renderAiModelSelect('mom-ai-model-select', res.models || [], res.selectedModel);

    const setupBtn = document.getElementById('ai-brief-setup-link');
    const emptyMsg = document.getElementById('ai-brief-empty-msg');
    if (setupBtn) setupBtn.classList.toggle('hidden', Boolean(res.aiEnabled) || !state.user?.isStrictAdmin);
    if (emptyMsg) {
      emptyMsg.innerHTML = res.aiEnabled
        ? `No AI Monthly Brief compiled for <strong>${escapeHtml(month)}</strong> yet. Click <strong>✨ Compile AI Monthly Brief</strong> above to analyze all discussions &amp; tasks.`
        : `OpenRouter AI Compiler is not configured yet. ${state.user?.isStrictAdmin ? 'Configure your free OpenRouter API key in Settings to unlock one-click Monthly Executive Briefs.' : 'Ask your Admin to enable OpenRouter AI in Settings.'}`;
    }

    if (res.brief) {
      renderMonthlyAiBrief(res.brief);
    } else {
      lastCompiledAiBrief = null;
      document.getElementById('ai-brief-content')?.classList.add('hidden');
      document.getElementById('ai-brief-actions')?.classList.add('hidden');
      document.getElementById('ai-brief-track-badge')?.classList.add('hidden');
      document.getElementById('ai-brief-empty')?.classList.remove('hidden');
      const metaEl = document.getElementById('ai-brief-meta');
      if (metaEl) metaEl.textContent = `Click "✨ Compile AI Monthly Brief" to generate a full-month executive summary of discussions, executed work, gaps, and improvements.`;
    }
  } catch (err) {
    console.warn('AI Brief load skipped:', err.message);
  }
};

window.compileMonthlyAiBrief = async function() {
  const monthInput = document.getElementById('mom-report-month');
  const month = (monthInput && monthInput.value) ? monthInput.value : new Date().toISOString().substring(0, 7);
  const model = document.getElementById('mom-ai-model-select')?.value || '';
  const btn = document.getElementById('btn-compile-ai-mom');
  const orig = btn ? btn.innerHTML : '';

  document.getElementById('ai-brief-empty')?.classList.add('hidden');
  document.getElementById('ai-brief-content')?.classList.add('hidden');
  document.getElementById('ai-brief-loading')?.classList.remove('hidden');
  if (btn) { btn.disabled = true; btn.innerHTML = '⏳ Compiling AI Brief...'; }

  try {
    const res = await apiFetch('/api/meetings/monthly-report/ai-compile', {
      method: 'POST',
      body: JSON.stringify({ month, workspace_id: state.selectedWorkspace, model })
    });
    if (res.brief) {
      renderMonthlyAiBrief(res.brief);
      showToast(res.message || 'AI Monthly Brief compiled!');
    }
  } catch (err) {
    showToast(err.message, 'error');
    if (lastCompiledAiBrief) {
      document.getElementById('ai-brief-content')?.classList.remove('hidden');
    } else {
      document.getElementById('ai-brief-empty')?.classList.remove('hidden');
    }
  } finally {
    document.getElementById('ai-brief-loading')?.classList.add('hidden');
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
};

window.renderMonthlyAiBrief = function(brief) {
  if (!brief) return;
  lastCompiledAiBrief = brief;
  document.getElementById('ai-brief-empty')?.classList.add('hidden');
  document.getElementById('ai-brief-loading')?.classList.add('hidden');
  document.getElementById('ai-brief-content')?.classList.remove('hidden');
  document.getElementById('ai-brief-actions')?.classList.remove('hidden');

  const badge = document.getElementById('ai-brief-track-badge');
  if (badge) {
    const score = Number(brief.track_score || 0);
    const status = brief.track_status || (score >= 80 ? 'On Track' : score >= 55 ? 'Needs Attention' : 'At Risk');
    badge.textContent = `${score}% • ${status}`;
    badge.className = score >= 80
      ? 'px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200'
      : score >= 55
        ? 'px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200'
        : 'px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-red-100 text-red-800 border border-red-200';
    badge.classList.remove('hidden');
  }

  const metaEl = document.getElementById('ai-brief-meta');
  if (metaEl) {
    metaEl.textContent = `Model: ${brief.model_used || 'OpenRouter'} • Analyzed ${brief.meetings_analyzed || 0} meeting(s) & ${brief.tasks_analyzed || 0} task(s) • Compiled ${brief.compiled_at || ''} by ${brief.compiled_by || 'Admin'}`;
  }

  const sumEl = document.getElementById('ai-brief-summary');
  if (sumEl) sumEl.textContent = brief.executive_summary || 'No executive summary returned.';

  const renderList = (id, items, emptyText) => {
    const ul = document.getElementById(id);
    if (!ul) return;
    if (!Array.isArray(items) || !items.length) {
      ul.innerHTML = `<li class="list-none -ml-4 text-slate-400 italic">${escapeHtml(emptyText)}</li>`;
    } else {
      ul.innerHTML = items.map(it => `<li class="leading-relaxed">${escapeHtml(String(it))}</li>`).join('');
    }
  };

  renderList('ai-brief-discussions', brief.key_discussions, 'No discussion themes recorded.');
  renderList('ai-brief-done', brief.accomplishments_done, 'No completed items identified yet.');
  renderList('ai-brief-pending', brief.pending_and_gaps, 'No major gaps or pending blockers detected.');
  renderList('ai-brief-improvements', brief.improvements_and_roadmap, 'No improvement recommendations listed.');
};

window.copyMonthlyAiBrief = async function() {
  if (!lastCompiledAiBrief) return;
  const b = lastCompiledAiBrief;
  const text = [
    `AI EXECUTIVE MONTHLY MoM BRIEF — ${b.month}`,
    `On-Track Score: ${b.track_score}% (${b.track_status}) | Model: ${b.model_used}`,
    ``,
    `EXECUTIVE SUMMARY:`,
    b.executive_summary,
    ``,
    `WHOLE-MONTH DISCUSSIONS:`,
    ...(b.key_discussions || []).map(x => `• ${x}`),
    ``,
    `WHAT'S BEEN DONE (EXECUTED):`,
    ...(b.accomplishments_done || []).map(x => `• ${x}`),
    ``,
    `PENDING & EXECUTION GAPS:`,
    ...(b.pending_and_gaps || []).map(x => `• ${x}`),
    ``,
    `IMPROVEMENTS TO STAY ON TRACK:`,
    ...(b.improvements_and_roadmap || []).map(x => `• ${x}`)
  ].join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast('AI Monthly Brief copied to clipboard!');
  } catch {
    showToast('Could not access clipboard.', 'error');
  }
};

window.printMonthlyExecutiveReport = function() {
  const data = lastMonthlyReportData;
  if (!data) {
    showToast('Report data is still loading. Please try again in a moment.', 'error');
    return;
  }

  const monthInput = document.getElementById('mom-report-month');
  const month = (monthInput && monthInput.value) ? monthInput.value : new Date().toISOString().substring(0, 7);
  let monthLabel = month;
  try {
    const [y, m] = month.split('-').map(Number);
    if (y && m) monthLabel = new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  } catch {}

  const wsName = state.selectedWorkspace === 'all'
    ? 'All Workspaces (Company-Wide)'
    : (state.meta?.workspaces?.find(w => String(w.id) === String(state.selectedWorkspace))?.title || 'Workspace');
  const preparedBy = state.user ? `${state.user.first_name || ''} ${state.user.last_name || ''}`.trim() : 'Admin';
  const generatedAt = new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  const k = data.kpis || {};
  const digest = data.momDigest || [];
  const highlightsItems = digest.filter(d => d.mom_highlights && d.mom_highlights.trim());
  const scList = data.memberAttendanceScorecard || [];
  const gList = data.guestAttendanceScorecard || [];
  const brief = (lastCompiledAiBrief && lastCompiledAiBrief.month === month) ? lastCompiledAiBrief : null;

  const esc = (v) => escapeHtml(String(v ?? ''));
  const nl2br = (v) => esc(v).replace(/\n/g, '<br>');

  const renderBullets = (arr, emptyMsg) => {
    if (!Array.isArray(arr) || !arr.length) return `<li class="muted">${esc(emptyMsg)}</li>`;
    return arr.map(item => `<li>${esc(item)}</li>`).join('');
  };

  const aiBriefHtml = brief ? `
    <section class="section">
      <div class="sec-head">
        <div>
          <h2>1. AI Executive Monthly MoM Brief</h2>
          <div class="sub">Model: ${esc(brief.model_used || 'OpenRouter')} &bull; Analyzed ${brief.meetings_analyzed || 0} meetings &amp; ${brief.tasks_analyzed || 0} tasks</div>
        </div>
        <span class="score-pill ${brief.track_score >= 80 ? 'pill-green' : brief.track_score >= 55 ? 'pill-amber' : 'pill-red'}">
          ${Number(brief.track_score || 0)}% &bull; ${esc(brief.track_status || 'On Track')}
        </span>
      </div>
      <div class="summary-box">
        <div class="box-label">Executive Summary</div>
        <p>${nl2br(brief.executive_summary || '')}</p>
      </div>
      <div class="quad-grid">
        <div class="quad q-blue">
          <h3>Whole-Month Discussions</h3>
          <ul>${renderBullets(brief.key_discussions, 'No discussion themes recorded.')}</ul>
        </div>
        <div class="quad q-green">
          <h3>What's Been Done (Executed)</h3>
          <ul>${renderBullets(brief.accomplishments_done, 'No completed items identified.')}</ul>
        </div>
        <div class="quad q-amber">
          <h3>Pending &amp; Execution Gaps</h3>
          <ul>${renderBullets(brief.pending_and_gaps, 'No major gaps detected.')}</ul>
        </div>
        <div class="quad q-purple">
          <h3>Improvements to Stay on Track</h3>
          <ul>${renderBullets(brief.improvements_and_roadmap, 'No improvements listed.')}</ul>
        </div>
      </div>
    </section>
  ` : '';

  const attendanceRows = scList.length
    ? scList.map(u => {
        const rateCls = u.attendance_rate >= 85 ? 'c-green' : u.attendance_rate >= 60 ? 'c-amber' : 'c-red';
        return `
          <tr>
            <td><strong>${esc(u.name)}</strong></td>
            <td class="num">${u.invited}</td>
            <td class="num c-green"><strong>${(u.present || 0) + (u.late || 0)}</strong></td>
            <td class="num c-red"><strong>${u.absent || 0}</strong></td>
            <td class="num ${rateCls}"><strong>${u.attendance_rate}%</strong></td>
          </tr>`;
      }).join('')
    : `<tr><td colspan="5" class="muted center">No team attendance recorded for ${esc(monthLabel)}.</td></tr>`;

  const guestSectionHtml = gList.length ? `
    <div style="margin-top:14px;">
      <h3 class="sub-h3">External Guest Appearances (${k.totalGuestsAttended || 0} / ${k.totalGuestsInvited || 0} Attended)</h3>
      <table>
        <thead>
          <tr><th>Guest</th><th class="num">Invited</th><th class="num">Attended</th><th class="num">Absent</th><th class="num">Rate</th></tr>
        </thead>
        <tbody>
          ${gList.map(g => `
            <tr>
              <td><strong>${esc(g.name)}</strong>${g.email ? ` <span class="muted">(${esc(g.email)})</span>` : ''}</td>
              <td class="num">${g.invited}</td>
              <td class="num c-green"><strong>${(g.present || 0) + (g.late || 0)}</strong></td>
              <td class="num c-red"><strong>${g.absent || 0}</strong></td>
              <td class="num"><strong>${g.attendance_rate}%</strong></td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
  ` : '';

  const highlightsHtml = highlightsItems.length
    ? highlightsItems.map(item => `
        <div class="hl-card">
          <div class="hl-meta">
            <span class="tag">${esc(item.date)} &bull; ${item.scope === 'individual' ? '1-on-1' : 'Team'}</span>
            <strong>${esc(item.title)}</strong>
          </div>
          <p>${nl2br(item.mom_highlights)}</p>
          ${item.mom_decisions ? `<div class="hl-dec"><strong>Decision / Action:</strong> ${nl2br(item.mom_decisions)}</div>` : ''}
        </div>`).join('')
    : `<p class="muted">No team highlights recorded for ${esc(monthLabel)}.</p>`;

  const ledgerHtml = digest.length
    ? digest.map((m, idx) => {
        const pList = (m.participants || []).map(p => `${p.name} (${String(p.status || 'invited').toUpperCase()})`).join(', ') || 'None';
        return `
          <div class="mom-card">
            <div class="mom-head">
              <div>
                <div class="mom-date">${idx + 1}. ${esc(m.date)} &bull; ${esc(formatTime12h(m.start_time))} – ${esc(formatTime12h(m.end_time))} &bull; ${m.scope === 'individual' ? '1-on-1' : 'Team Meeting'}</div>
                <div class="mom-title">${esc(m.title)}</div>
              </div>
              <span class="tag">${esc(m.workspace_title || 'General')}</span>
            </div>
            <div class="mom-people"><strong>Attendance:</strong> ${esc(pList)}</div>
            ${m.mom_highlights ? `<div class="mom-block"><strong>Key Highlights:</strong> ${nl2br(m.mom_highlights)}</div>` : ''}
            ${m.mom_discussion ? `<div class="mom-block"><strong>Discussion:</strong> ${nl2br(m.mom_discussion)}</div>` : ''}
            ${m.mom_decisions ? `<div class="mom-block mom-dec"><strong>Decisions &amp; Action Items:</strong> ${nl2br(m.mom_decisions)}</div>` : ''}
            ${(!m.mom_highlights && !m.mom_discussion && !m.mom_decisions) ? `<div class="muted" style="font-style:italic;margin-top:4px;">No Minutes of Meeting recorded for this session.</div>` : ''}
          </div>`;
      }).join('')
    : `<p class="muted">No meetings scheduled in ${esc(monthLabel)}.</p>`;

  const secNum = (offset) => (brief ? offset + 1 : offset);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Executive Monthly MoM Report — ${esc(monthLabel)}</title>
  <style>
    @page { size: A4 portrait; margin: 14mm 14mm 16mm 14mm; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
      color: #0f172a;
      background: #ffffff;
      margin: 0;
      padding: 0;
      font-size: 11px;
      line-height: 1.48;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .toolbar {
      position: sticky; top: 0; z-index: 10;
      background: #0f172a; color: #fff;
      padding: 10px 18px;
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      font-size: 12px;
    }
    .toolbar button {
      background: #2563eb; color: #fff; border: 0; border-radius: 6px;
      padding: 7px 14px; font-weight: 600; cursor: pointer; font-size: 12px;
    }
    .toolbar button.sec { background: #334155; }
    .page { max-width: 820px; margin: 0 auto; padding: 18px 20px 28px; }
    .header {
      border-bottom: 2px solid #1e293b;
      padding-bottom: 12px;
      margin-bottom: 16px;
      display: flex; justify-content: space-between; align-items: flex-end; gap: 16px;
    }
    .header h1 { margin: 0; font-size: 20px; color: #0f172a; letter-spacing: -0.01em; }
    .header .meta { font-size: 11px; color: #475569; margin-top: 3px; }
    .header .right { text-align: right; font-size: 10.5px; color: #475569; }
    .kpi-grid {
      display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px;
      margin-bottom: 18px;
    }
    .kpi {
      border: 1px solid #cbd5e1; border-radius: 8px; padding: 9px 10px; background: #f8fafc;
    }
    .kpi .lbl { font-size: 9px; font-weight: 700; text-transform: uppercase; color: #64748b; }
    .kpi .val { font-size: 18px; font-weight: 800; color: #0f172a; margin-top: 2px; }
    .kpi .sub { font-size: 9.5px; color: #64748b; }
    .section { margin-bottom: 18px; }
    .sec-head {
      display: flex; justify-content: space-between; align-items: center; gap: 10px;
      border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin-bottom: 10px;
    }
    .sec-head h2 { margin: 0; font-size: 14px; color: #0f172a; }
    .sec-head .sub { font-size: 10px; color: #64748b; }
    .sub-h3 { margin: 0 0 6px; font-size: 11.5px; color: #334155; }
    .score-pill {
      padding: 4px 10px; border-radius: 999px; font-size: 10.5px; font-weight: 700; white-space: nowrap;
    }
    .pill-green { background: #dcfce7; color: #166534; border: 1px solid #86efac; }
    .pill-amber { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
    .pill-red { background: #fee2e2; color: #991b1b; border: 1px solid #fca5a5; }
    .summary-box {
      background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px;
      padding: 10px 12px; margin-bottom: 10px; break-inside: avoid;
    }
    .box-label { font-size: 9.5px; font-weight: 700; text-transform: uppercase; color: #4338ca; margin-bottom: 4px; }
    .summary-box p { margin: 0; font-size: 11px; color: #1e293b; }
    .quad-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .quad {
      border-radius: 8px; padding: 10px 12px; border: 1px solid #e2e8f0; break-inside: avoid;
    }
    .quad h3 { margin: 0 0 6px; font-size: 11.5px; }
    .quad ul { margin: 0; padding-left: 16px; }
    .quad li { margin-bottom: 4px; }
    .q-blue { background: #eff6ff; border-color: #bfdbfe; } .q-blue h3 { color: #1e3a8a; }
    .q-green { background: #ecfdf5; border-color: #a7f3d0; } .q-green h3 { color: #065f46; }
    .q-amber { background: #fffbeb; border-color: #fde68a; } .q-amber h3 { color: #92400e; }
    .q-purple { background: #faf5ff; border-color: #e9d5ff; } .q-purple h3 { color: #581c87; }
    table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
    th, td { border: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; font-size: 9.5px; text-transform: uppercase; color: #475569; }
    .num { text-align: center; }
    .center { text-align: center; }
    .c-green { color: #059669; } .c-amber { color: #d97706; } .c-red { color: #dc2626; }
    .muted { color: #64748b; }
    .hl-card {
      border: 1px solid #fde68a; background: #fffbeb; border-radius: 8px;
      padding: 9px 11px; margin-bottom: 8px; break-inside: avoid;
    }
    .hl-meta { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
    .hl-card p { margin: 0; }
    .hl-dec { margin-top: 5px; padding-top: 5px; border-top: 1px solid #fde68a; color: #065f46; font-size: 10.5px; }
    .tag {
      display: inline-block; padding: 2px 7px; border-radius: 4px;
      background: #e2e8f0; color: #334155; font-size: 9.5px; font-weight: 700;
    }
    .mom-card {
      border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 12px;
      margin-bottom: 10px; background: #ffffff; break-inside: avoid;
    }
    .mom-head {
      display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;
      border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin-bottom: 6px;
    }
    .mom-date { font-size: 10px; font-weight: 700; color: #475569; }
    .mom-title { font-size: 12.5px; font-weight: 800; color: #0f172a; margin-top: 2px; }
    .mom-people { font-size: 10px; color: #475569; margin-bottom: 5px; }
    .mom-block { margin-top: 5px; font-size: 10.5px; color: #1e293b; }
    .mom-dec { background: #ecfdf5; border-left: 3px solid #10b981; padding: 5px 8px; border-radius: 4px; }
    .footer {
      margin-top: 16px; padding-top: 8px; border-top: 1px solid #e2e8f0;
      font-size: 9.5px; color: #64748b; display: flex; justify-content: space-between;
    }
    @media print {
      .toolbar { display: none !important; }
      .page { max-width: none; padding: 0; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div><strong>Executive Monthly MoM Report — ${esc(monthLabel)}</strong> (${esc(wsName)})</div>
    <div style="display:flex;gap:8px;">
      <button type="button" onclick="window.print()">🖨 Print / Save as PDF</button>
      <button type="button" class="sec" onclick="window.close()">Close</button>
    </div>
  </div>

  <div class="page">
    <div class="header">
      <div>
        <h1>Executive Monthly MoM Report</h1>
        <div class="meta"><strong>${esc(monthLabel)}</strong> &bull; ${esc(wsName)}</div>
      </div>
      <div class="right">
        <div>Prepared by: <strong>${esc(preparedBy)}</strong></div>
        <div>Generated: ${esc(generatedAt)}</div>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="lbl">Meetings</div>
        <div class="val">${k.totalSessions || 0}</div>
        <div class="sub">${k.teamMeetingsCount || 0} Team &bull; ${k.individualMeetingsCount || 0} 1-on-1</div>
      </div>
      <div class="kpi">
        <div class="lbl">MoM Logged</div>
        <div class="val" style="color:#2563eb;">${k.completedWithMom || 0}</div>
        <div class="sub">with minutes</div>
      </div>
      <div class="kpi">
        <div class="lbl">Avg Attendance</div>
        <div class="val" style="color:#059669;">${k.overallAttendanceRate || 0}%</div>
        <div class="sub">present + late</div>
      </div>
      <div class="kpi">
        <div class="lbl">Highlights</div>
        <div class="val" style="color:#d97706;">${highlightsItems.length}</div>
        <div class="sub">key points</div>
      </div>
      <div class="kpi">
        <div class="lbl">Recurring Rules</div>
        <div class="val" style="color:#7c3aed;">${k.activeRecurringRules || 0}</div>
        <div class="sub">active</div>
      </div>
    </div>

    ${aiBriefHtml}

    <section class="section">
      <div class="sec-head">
        <div>
          <h2>${secNum(1)}. Team Attendance Scorecard</h2>
          <div class="sub">Monthly attendance reliability across all invited meetings</div>
        </div>
      </div>
      <table>
        <thead>
          <tr><th>Team Member</th><th class="num">Invited</th><th class="num">Present</th><th class="num">Absent</th><th class="num">Rate</th></tr>
        </thead>
        <tbody>${attendanceRows}</tbody>
      </table>
      ${guestSectionHtml}
    </section>

    <section class="section">
      <div class="sec-head">
        <div>
          <h2>${secNum(2)}. Monthly Highlights &amp; Escalations</h2>
          <div class="sub">Key points raised by the team for higher management review</div>
        </div>
      </div>
      ${highlightsHtml}
    </section>

    <section class="section">
      <div class="sec-head">
        <div>
          <h2>${secNum(3)}. Complete Minutes of Meeting (MoM) Ledger</h2>
          <div class="sub">Chronological record of every meeting, attendance, discussion, and decision</div>
        </div>
      </div>
      ${ledgerHtml}
    </section>

    <div class="footer">
      <span>Task Manager &bull; Executive Monthly MoM Report (${esc(monthLabel)})</span>
      <span>Confidential — Internal Management Review</span>
    </div>
  </div>

  <script>
    window.addEventListener('load', function() {
      setTimeout(function() { window.print(); }, 250);
    });
  </script>
</body>
</html>`;

  const win = window.open('', '_blank', 'width=980,height=800');
  if (!win) {
    showToast('Please allow pop-ups in your browser to open the clean Print PDF report.', 'error');
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
};

// Interactive Multi-Turn AI Q&A Conversation for Monthly MoM Report
let aiChatHistory = [];
let aiChatActiveMonth = '';
let aiChatBusy = false;

function formatAiChatText(raw) {
  const safe = escapeHtml(String(raw || ''));
  return safe
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

function renderMonthlyAiChat(showTyping = false) {
  const box = document.getElementById('ai-chat-messages');
  const clearBtn = document.getElementById('btn-clear-ai-chat');
  if (!box) return;
  const hasMsgs = aiChatHistory.length > 0 || showTyping;
  box.classList.toggle('hidden', !hasMsgs);
  if (clearBtn) clearBtn.classList.toggle('hidden', aiChatHistory.length === 0);
  if (!hasMsgs) { box.innerHTML = ''; return; }

  let html = aiChatHistory.map((m, idx) => {
    if (m.role === 'user') {
      return `
        <div class="flex justify-end">
          <div class="max-w-[85%] px-3.5 py-2 rounded-2xl rounded-br-sm bg-indigo-600 text-white text-xs leading-relaxed shadow-xs">
            ${formatAiChatText(m.content)}
          </div>
        </div>
      `;
    }
    return `
      <div class="flex justify-start">
        <div class="max-w-[90%] px-3.5 py-2.5 rounded-2xl rounded-bl-sm bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 text-xs leading-relaxed space-y-1.5">
          <div>${formatAiChatText(m.content)}</div>
          <div class="flex items-center justify-between gap-3 pt-1 border-t border-slate-200/70 dark:border-slate-700/70 text-[10px] text-slate-400">
            <span>🤖 ${escapeHtml(m.modelUsed || 'OpenRouter AI')}</span>
            <button type="button" onclick="copyAiChatReply(${idx})" class="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold">📋 Copy</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  if (showTyping) {
    html += `
      <div class="flex justify-start">
        <div class="px-3.5 py-2 rounded-2xl rounded-bl-sm bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-xs flex items-center gap-2">
          <span class="inline-block w-3.5 h-3.5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin"></span>
          <span>Reviewing this month's meetings, MoMs &amp; tasks...</span>
        </div>
      </div>
    `;
  }

  box.innerHTML = html;
  box.scrollTop = box.scrollHeight;
}

window.copyAiChatReply = async function(idx) {
  const m = aiChatHistory[idx];
  if (!m) return;
  try {
    await navigator.clipboard.writeText(m.content);
    showToast('AI answer copied!');
  } catch {
    showToast('Could not copy answer.', 'error');
  }
};

window.clearMonthlyAiChat = function() {
  aiChatHistory = [];
  renderMonthlyAiChat(false);
};

window.askQuickMonthlyAiQuestion = function(q) {
  const inp = document.getElementById('ai-chat-input');
  if (inp) inp.value = q;
  sendMonthlyAiChat(null, q);
};

window.sendMonthlyAiChat = async function(e, presetQuestion = null) {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  if (aiChatBusy) return;
  const inp = document.getElementById('ai-chat-input');
  const btn = document.getElementById('btn-send-ai-chat');
  const question = String(presetQuestion !== null ? presetQuestion : (inp?.value || '')).trim();
  if (!question) return;

  const monthInput = document.getElementById('mom-report-month');
  const month = (monthInput && monthInput.value) ? monthInput.value : new Date().toISOString().substring(0, 7);
  const model = document.getElementById('mom-ai-model-select')?.value || '';

  // Capture prior turns before appending the new question
  const priorHistory = aiChatHistory.map(m => ({ role: m.role, content: m.content }));
  aiChatHistory.push({ role: 'user', content: question });
  if (inp) inp.value = '';
  aiChatBusy = true;
  if (btn) { btn.disabled = true; btn.textContent = 'Thinking...'; }
  renderMonthlyAiChat(true);

  try {
    const res = await apiFetch('/api/meetings/monthly-report/ai-chat', {
      method: 'POST',
      body: JSON.stringify({
        month,
        workspace_id: state.selectedWorkspace,
        model,
        question,
        history: priorHistory
      })
    });
    aiChatHistory.push({
      role: 'assistant',
      content: res.reply || 'No response returned.',
      modelUsed: res.modelUsed || model || 'OpenRouter AI'
    });
    renderMonthlyAiChat(false);
  } catch (err) {
    // Remove failed user bubble or show error inline
    aiChatHistory.push({
      role: 'assistant',
      content: `⚠️ Error: ${err.message}`,
      modelUsed: 'System'
    });
    renderMonthlyAiChat(false);
    showToast(err.message, 'error');
  } finally {
    aiChatBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Ask AI ➤'; }
  }
};

window.copyTextById = async function(elId) {
  const el = document.getElementById(elId);
  if (!el) return;
  try {
    await navigator.clipboard.writeText(el.value);
    showToast('Copied to clipboard!');
  } catch {
    el.select();
    document.execCommand('copy');
    showToast('Copied to clipboard!');
  }
};

window.connectGoogleCalendar = async function() {
  try {
    const res = await apiFetch('/api/google-calendar/auth-url');
    if (res.authUrl) window.location.href = res.authUrl;
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.shareGoogleCalendarWithTeam = async function() {
  try {
    showToast('Sharing Google Calendar with all active team members...');
    const res = await apiFetch('/api/google-calendar/share-team', { method: 'POST', body: JSON.stringify({}) });
    showToast(res.message);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.syncUpcomingToGoogleCalendar = async function() {
  try {
    showToast('Syncing upcoming meetings to Google Calendar...');
    const res = await apiFetch('/api/google-calendar/sync-upcoming', { method: 'POST', body: JSON.stringify({}) });
    showToast(res.message);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.disconnectGoogleCalendar = async function() {
  if (!confirm('Disconnect Google Calendar sync?')) return;
  try {
    const res = await apiFetch('/api/google-calendar/disconnect', { method: 'POST', body: JSON.stringify({}) });
    showToast(res.message);
    await loadEmailSettings();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.toggleAllWaEvents = function(checked) {
  document.querySelectorAll('input[name="wa_event"]').forEach(cb => {
    cb.checked = Boolean(checked);
  });
};

window.sendTestWhatsApp = async function() {
  const phone = (document.getElementById('wa-test-phone')?.value || '').trim();
  if (!phone) {
    showToast('Please enter a test WhatsApp phone number (e.g. 971551651588).', 'error');
    return;
  }
  const btn = document.getElementById('wa-test-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }
  try {
    showToast('Sending test WhatsApp message via OpenWA...');
    const res = await apiFetch('/api/whatsapp-settings/test', {
      method: 'POST',
      body: JSON.stringify({ phone })
    });
    showToast(res.message);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '💬 Send Test WhatsApp'; }
  }
};

window.sendTestSmtpEmail = async function() {
  const to_email = document.getElementById('es-test-recipient').value || state.user?.email;
  try {
    showToast('Sending test email via SMTP...');
    const res = await apiFetch('/api/email-settings/test', {
      method: 'POST',
      body: JSON.stringify({ to_email })
    });
    showToast(res.message);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function bindEvents() {
  document.getElementById('theme-toggle-btn').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('ceo_theme', state.theme);
    applyTheme();
    if (state.overview) renderCharts(state.overview);
  });

  document.getElementById('open-customize-btn').addEventListener('click', () => {
    document.getElementById('customize-bar').classList.toggle('hidden');
  });

  document.querySelectorAll('.widget-toggle').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const target = document.getElementById(e.target.dataset.target);
      if (target) {
        if (e.target.checked) target.classList.remove('hidden');
        else target.classList.add('hidden');
      }
    });
  });

  document.getElementById('apply-date-filter-btn').addEventListener('click', async () => {
    state.dateFilter.start_date = document.getElementById('overview-start-date').value;
    state.dateFilter.end_date = document.getElementById('overview-end-date').value;
    await loadAllData();
    showToast('Date filter applied');
  });

  document.getElementById('clear-date-filter-btn').addEventListener('click', async () => {
    document.getElementById('overview-start-date').value = '';
    document.getElementById('overview-end-date').value = '';
    state.dateFilter = { start_date: '', end_date: '' };
    await loadAllData();
    showToast('Date filter cleared');
  });

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    const okEl = document.getElementById('login-success');
    errEl.classList.add('hidden');
    if (okEl) okEl.classList.add('hidden');
    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;

    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password })
      });
      state.token = res.token;
      state.user = res.user;
      localStorage.setItem('ceo_token', res.token);
      showToast(`Welcome back, ${res.user.first_name}!`);
      await enterDashboard();
    } catch (err) {
      errEl.textContent = err.message || 'Invalid credentials';
      errEl.classList.remove('hidden');
    }
  });

  // Forgot Password UI Handlers
  window.openForgotPasswordView = function() {
    document.getElementById('login-form').classList.add('hidden');
    document.getElementById('forgot-password-panel').classList.remove('hidden');
    document.getElementById('forgot-step1-form').classList.remove('hidden');
    document.getElementById('forgot-step2-form').classList.add('hidden');
    document.getElementById('fp-error').classList.add('hidden');
    document.getElementById('fp-step2-error').classList.add('hidden');
    const existingEmail = document.getElementById('login-email').value.trim();
    if (existingEmail) document.getElementById('fp-email').value = existingEmail;
  };

  window.closeForgotPasswordView = function(successMsg = '') {
    document.getElementById('forgot-password-panel').classList.add('hidden');
    document.getElementById('login-form').classList.remove('hidden');
    document.getElementById('login-error').classList.add('hidden');
    const okEl = document.getElementById('login-success');
    if (okEl) {
      if (successMsg) {
        okEl.textContent = successMsg;
        okEl.classList.remove('hidden');
      } else {
        okEl.classList.add('hidden');
      }
    }
  };

  window.resendForgotPasswordCode = function() {
    document.getElementById('forgot-step2-form').classList.add('hidden');
    document.getElementById('forgot-step1-form').classList.remove('hidden');
    document.getElementById('fp-error').classList.add('hidden');
  };

  document.getElementById('forgot-step1-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('fp-error');
    const btn = document.getElementById('fp-send-btn');
    errEl.classList.add('hidden');
    const email = document.getElementById('fp-email').value.trim();
    btn.disabled = true;
    btn.textContent = 'Sending code...';
    try {
      const res = await apiFetch('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email })
      });
      document.getElementById('fp-sent-banner').textContent = res.message;
      document.getElementById('fp-code').value = '';
      document.getElementById('fp-new-password').value = '';
      document.getElementById('fp-confirm-password').value = '';
      document.getElementById('forgot-step1-form').classList.add('hidden');
      document.getElementById('forgot-step2-form').classList.remove('hidden');
    } catch (err) {
      errEl.textContent = err.message || 'Could not send reset code';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send 6-Digit Reset Code';
    }
  });

  document.getElementById('forgot-step2-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('fp-step2-error');
    const btn = document.getElementById('fp-reset-btn');
    errEl.classList.add('hidden');

    const email = document.getElementById('fp-email').value.trim();
    const code = document.getElementById('fp-code').value.trim();
    const newPassword = document.getElementById('fp-new-password').value;
    const confirmPassword = document.getElementById('fp-confirm-password').value;

    if (newPassword !== confirmPassword) {
      errEl.textContent = 'Passwords do not match.';
      errEl.classList.remove('hidden');
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Updating password...';
    try {
      const res = await apiFetch('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ email, code, new_password: newPassword })
      });
      document.getElementById('login-email').value = email;
      document.getElementById('login-password').value = '';
      closeForgotPasswordView(res.message);
    } catch (err) {
      errEl.textContent = err.message || 'Failed to reset password';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Reset Password';
    }
  });

  document.getElementById('logout-btn').addEventListener('click', handleLogout);

  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('global-workspace-select').addEventListener('change', async (e) => {
    state.selectedWorkspace = e.target.value;
    localStorage.setItem('ceo_workspace', state.selectedWorkspace);
    await loadAllData();
    showToast('Workspace updated');
  });

  document.getElementById('refresh-data-btn').addEventListener('click', async () => {
    await loadAllData();
    showToast('Refreshed live data');
  });
  document.getElementById('quick-new-project-btn').addEventListener('click', () => openProjectModal());
  document.getElementById('quick-new-task-btn').addEventListener('click', () => openTaskModal());

  ['filter-project-search', 'filter-project-status', 'filter-project-priority', 'filter-project-user'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', renderProjectsViews);
    document.getElementById(id)?.addEventListener('change', renderProjectsViews);
  });

  ['filter-task-search', 'filter-task-project', 'filter-task-status', 'filter-task-priority', 'filter-task-user'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', renderTasksViews);
    document.getElementById(id)?.addEventListener('change', renderTasksViews);
  });

  // Quick Todo Form
  document.getElementById('quick-todo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('quick-todo-input');
    if (!input.value.trim()) return;
    try {
      await apiFetch('/api/todos', {
        method: 'POST',
        body: JSON.stringify({ title: input.value.trim() })
      });
      input.value = '';
      await loadAllData();
      showToast('Added to checklist');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Project Form
  document.getElementById('project-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('proj-id').value;
    const user_ids = Array.from(document.querySelectorAll('input[name="proj_user_ids"]:checked')).map(cb => Number(cb.value));
    const tag_ids = Array.from(document.querySelectorAll('input[name="proj_tag_ids"]:checked')).map(cb => Number(cb.value));

    const payload = {
      title: document.getElementById('proj-title').value,
      workspace_id: Number(document.getElementById('proj-workspace').value),
      status_id: Number(document.getElementById('proj-status').value),
      priority_id: Number(document.getElementById('proj-priority').value) || null,
      budget: document.getElementById('proj-budget').value || null,
      start_date: document.getElementById('proj-start-date').value || null,
      end_date: document.getElementById('proj-end-date').value || null,
      task_accessibility: document.getElementById('proj-task-accessibility').value,
      enable_tasks_time_entries: document.getElementById('proj-time-entries').checked ? 1 : 0,
      send_email_notification: document.getElementById('proj-send-email')?.checked ?? true,
      description: document.getElementById('proj-description').value || null,
      user_ids,
      tag_ids
    };

    try {
      if (id) {
        await apiFetch(`/api/projects/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('Project updated');
      } else {
        await apiFetch('/api/projects', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Project created & team notified');
      }
      closeProjectModal();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Task Form (With Time-Slot, Recurring & Reminder)
  document.getElementById('task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('task-id').value;
    const user_ids = Array.from(document.querySelectorAll('input[name="task_user_ids"]:checked')).map(cb => Number(cb.value));

    const payload = {
      title: document.getElementById('task-title').value,
      project_id: Number(document.getElementById('task-project').value),
      status_id: Number(document.getElementById('task-status').value),
      priority_id: Number(document.getElementById('task-priority').value) || null,
      start_date: document.getElementById('task-start-date').value || null,
      due_date: document.getElementById('task-due-date').value || null,
      start_time: document.getElementById('task-start-time').value || null,
      end_time: document.getElementById('task-end-time').value || null,
      is_recurring: document.getElementById('task-is-recurring').checked,
      recurring_frequency: document.getElementById('task-recurring-frequency').value,
      recurring_occurrences: document.getElementById('task-recurring-occurrences').value || null,
      enable_reminder: document.getElementById('task-enable-reminder').checked,
      reminder_frequency: document.getElementById('task-reminder-frequency').value,
      reminder_time: document.getElementById('task-reminder-time').value || '09:00',
      send_email_notification: document.getElementById('task-send-email').checked,
      completion_percentage: Number(document.getElementById('task-completion').value || 0),
      description: document.getElementById('task-description').value || null,
      user_ids
    };

    try {
      if (id) {
        await apiFetch(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('Task & time slot updated');
      } else {
        await apiFetch('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Task scheduled & email notification sent');
      }
      closeTaskModal();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Meeting Form (Create OR Edit with Silent/New-Only/All Notify Control)
  document.getElementById('meeting-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('mt-edit-id')?.value;
    const user_ids = Array.from(document.querySelectorAll('input[name="mt_user_ids"]:checked')).map(cb => Number(cb.value));
    const recFreq = document.getElementById('mt-recurring-freq').value;
    const notify_mode = document.querySelector('input[name="mt_edit_notify_mode"]:checked')?.value || 'none';
    let update_recurring_series = Boolean(document.getElementById('mt-edit-update-series')?.checked);

    const newStartTimeVal = document.getElementById('mt-start-time').value;
    const newEndTimeVal = document.getElementById('mt-end-time').value;
    const newTitleVal = document.getElementById('mt-title').value;
    const newDateVal = document.getElementById('mt-date').value;

    // Validate GMT+4 (UAE) date/time for newly scheduled meetings
    if (!editId) {
      const uae = getUaeNow();
      if (newDateVal < uae.dateStr) {
        showToast(`Cannot schedule a meeting on a past date (Today GMT+4 is ${uae.dateStr}).`, 'error');
        return;
      }
      if (newDateVal === uae.dateStr && newStartTimeVal < uae.hhmm) {
        showToast(`Start time ${formatTime12h(newStartTimeVal)} has already passed (Current UAE time: ${formatTime12h(uae.hhmm)}).`, 'error');
        syncMeetingDateTimeMinAndPresets(false);
        return;
      }
    }
    if (newEndTimeVal <= newStartTimeVal) {
      showToast('End time must be after start time.', 'error');
      return;
    }

    // Explicitly ask the user when changing the time of a recurring meeting
    if (editId && state.editingMeetingOrig?.isSeries && Number(state.editingMeetingOrig.id) === Number(editId)) {
      const timeChanged = (newStartTimeVal !== state.editingMeetingOrig.start_time) || (newEndTimeVal !== state.editingMeetingOrig.end_time);
      if (timeChanged) {
        const applyAll = confirm(
          `You changed the time of recurring meeting "${newTitleVal}" (${formatTime12h(state.editingMeetingOrig.start_time)} → ${formatTime12h(newStartTimeVal)}).\n\n` +
          `Click OK to update ALL upcoming meetings in this series across the calendar.\n` +
          `Click Cancel to update ONLY this single meeting.`
        );
        update_recurring_series = applyAll;
        const seriesCb = document.getElementById('mt-edit-update-series');
        if (seriesCb) seriesCb.checked = applyAll;
      }
    }

    const payload = {
      title: document.getElementById('mt-title').value,
      workspace_id: Number(document.getElementById('mt-workspace').value),
      meeting_date: document.getElementById('mt-date').value,
      start_time: document.getElementById('mt-start-time').value,
      end_time: document.getElementById('mt-end-time').value,
      scope: document.getElementById('mt-scope').value || 'team',
      meeting_mode: document.getElementById('mt-mode')?.value || 'on_location',
      meeting_mode_detail: (document.getElementById('mt-mode-detail')?.value || '').trim(),
      is_recurring: recFreq !== 'none',
      recurring_frequency: recFreq !== 'none' ? recFreq : null,
      recurring_interval: recFreq === 'custom' ? Math.max(1, Number(document.getElementById('mt-custom-interval')?.value) || 1) : 1,
      recurring_unit: recFreq === 'custom' ? (document.getElementById('mt-custom-unit')?.value || 'weeks') : 'weeks',
      recurring_weekdays: recFreq === 'weekdays' ? Array.from(document.querySelectorAll('input[name="mt_weekdays"]:checked')).map(cb => Number(cb.value)) : [],
      agenda_notes: document.getElementById('mt-agenda-notes').value || '',
      send_email_notification: document.getElementById('mt-send-email').checked,
      notify_mode,
      update_recurring_series,
      allow_conflict_override: Boolean(document.getElementById('mt-conflict-override')?.checked),
      client_ids: Array.from(document.querySelectorAll('input[name="mt_client_ids"]:checked')).map(cb => Number(cb.value)),
      guests: draftMeetingGuests,
      generate_future_weeks: 4,
      user_ids
    };
    try {
      if (editId) {
        const res = await saveMeetingWithBreakCheck(`/api/meetings/${editId}`, 'PUT', payload);
        if (!res) return;
        showToast(res.message || 'Meeting updated');
      } else {
        const res = await saveMeetingWithBreakCheck('/api/meetings', 'POST', payload);
        if (!res) return;
        showToast(res.message || 'Meeting scheduled & email invitations sent');
      }
      closeMeetingModal();
      await loadAllData();
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Postpone / Reschedule Meeting Form
  document.getElementById('meeting-postpone-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById('postpone-meeting-id').value);
    const payload = {
      new_date: document.getElementById('postpone-new-date').value,
      new_start_time: document.getElementById('postpone-new-start').value,
      new_end_time: document.getElementById('postpone-new-end').value,
      reason: document.getElementById('postpone-reason').value,
      send_email_notification: document.getElementById('postpone-send-email').checked
    };
    try {
      const res = await saveMeetingWithBreakCheck(`/api/meetings/${id}/postpone`, 'PUT', payload);
      if (!res) return;
      showToast(res.message);
      closePostponeMeetingModal();
      await loadAllData();
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Cancel Meeting Form
  document.getElementById('meeting-cancel-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById('cancel-meeting-id')?.value);
    const payload = {
      reason: document.getElementById('cancel-meeting-reason')?.value.trim() || '',
      send_email_notification: Boolean(document.getElementById('cancel-meeting-send-email')?.checked)
    };
    try {
      const res = await apiFetch(`/api/meetings/${id}/cancel`, { method: 'PUT', body: JSON.stringify(payload) });
      showToast(res.message || 'Meeting cancelled');
      closeCancelMeetingModal();
      await loadAllData();
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Meeting Attendance & Minutes of Meeting (MoM) Form
  document.getElementById('meeting-mom-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const meetingId = Number(document.getElementById('mom-meeting-id').value);
    const actTitle = document.getElementById('mom-action-task-title').value?.trim();
    const actProj = document.getElementById('mom-action-task-project').value;
    const actUser = document.getElementById('mom-action-task-user').value;

    const create_tasks = [];
    if (actTitle && actProj) {
      create_tasks.push({
        title: actTitle,
        project_id: Number(actProj),
        assignee_id: actUser ? Number(actUser) : null,
        due_date: new Date().toISOString().substring(0, 10)
      });
    }

    const payload = {
      status: document.getElementById('mom-meeting-status').value,
      attendance: currentMomAttendanceMap,
      guests: currentMomGuests,
      guest_attendance: currentMomGuestAttendanceMap,
      mom_highlights: document.getElementById('mom-highlights').value,
      mom_discussion: document.getElementById('mom-discussion').value,
      mom_decisions: document.getElementById('mom-decisions').value,
      create_tasks,
      email_mom_to_participants: document.getElementById('mom-send-email').checked
    };

    try {
      const res = await apiFetch(`/api/meetings/${meetingId}/governance`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast(res.message);
      closeMeetingMomModal();
      await loadAllData();
      if (!document.getElementById('meetings-subview-report')?.classList.contains('hidden')) {
        await loadMonthlyMeetingReport();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Instant Notification / Email Broadcast Form
  document.getElementById('notify-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const user_ids = Array.from(document.querySelectorAll('input[name="nt_user_ids"]:checked')).map(cb => Number(cb.value));
    const payload = {
      subject: document.getElementById('nt-subject').value,
      message: document.getElementById('nt-message').value,
      user_ids,
      send_email: true
    };
    try {
      const res = await apiFetch('/api/notifications/send', { method: 'POST', body: JSON.stringify(payload) });
      showToast(res.message);
      closeNotifyModal();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // User Form
  document.getElementById('user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('usr-id').value;
    const workspace_ids = Array.from(document.querySelectorAll('input[name="usr_ws_ids"]:checked')).map(cb => Number(cb.value));

    const payload = {
      first_name: document.getElementById('usr-first-name').value,
      last_name: document.getElementById('usr-last-name').value,
      email: document.getElementById('usr-email').value,
      phone: document.getElementById('usr-phone').value,
      role_id: Number(document.getElementById('usr-role').value),
      status: Number(document.getElementById('usr-status').value),
      password: document.getElementById('usr-password').value || undefined,
      workspace_ids
    };
    // Left out when the saved breaks could not be loaded, so they are never overwritten by an empty list
    if (userModalBreaksReady) {
      payload.breaks = readUserBreakRows();
      const badBreak = payload.breaks.map(validateBreakDraft).find(Boolean);
      if (badBreak) {
        showToast(badBreak, 'error');
        return;
      }
    }

    try {
      if (id) {
        const res = await apiFetch(`/api/users/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast(/could not/.test(res.message || '') ? res.message : 'Team member updated');
      } else {
        const res = await apiFetch('/api/users', { method: 'POST', body: JSON.stringify(payload) });
        showToast(res.message || 'Team member created & welcome email sent');
      }
      closeUserModal();
      clearBreakCaches();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Break Times Form
  document.getElementById('break-form').addEventListener('submit', submitBreakForm);

  // Client Form
  document.getElementById('client-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      first_name: document.getElementById('cli-first-name').value,
      last_name: document.getElementById('cli-last-name').value,
      company: document.getElementById('cli-company').value,
      email: document.getElementById('cli-email').value,
      phone: document.getElementById('cli-phone').value
    };
    try {
      await apiFetch('/api/clients', { method: 'POST', body: JSON.stringify(payload) });
      showToast('Client added');
      closeClientModal();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Workspace Form (Create or Edit)
  document.getElementById('workspace-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const wsId = document.getElementById('ws-id').value;
    const user_ids = Array.from(document.querySelectorAll('input[name="ws_user_ids"]:checked')).map(cb => Number(cb.value));
    const title = document.getElementById('ws-title').value;
    const is_primary = document.getElementById('ws-is-primary').checked ? 1 : 0;
    try {
      if (wsId) {
        await apiFetch(`/api/workspaces/${wsId}`, { method: 'PUT', body: JSON.stringify({ title, is_primary, user_ids }) });
        showToast('Workspace updated');
      } else {
        await apiFetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ title, is_primary, user_ids }) });
        showToast('Workspace created');
      }
      closeWorkspaceModal();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Add Status Form
  document.getElementById('add-status-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('new-status-title').value;
    const color = document.getElementById('new-status-color').value;
    try {
      await apiFetch('/api/statuses', { method: 'POST', body: JSON.stringify({ title, color }) });
      document.getElementById('new-status-title').value = '';
      showToast('Status added');
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Add Priority Form
  document.getElementById('add-priority-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('new-priority-title').value;
    const color = document.getElementById('new-priority-color').value;
    try {
      await apiFetch('/api/priorities', { method: 'POST', body: JSON.stringify({ title, color }) });
      document.getElementById('new-priority-title').value = '';
      showToast('Priority added');
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Add Tag Form
  document.getElementById('add-tag-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('new-tag-title').value;
    try {
      await apiFetch('/api/tags', { method: 'POST', body: JSON.stringify({ title }) });
      document.getElementById('new-tag-title').value = '';
      showToast('Tag added');
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Role Form
  document.getElementById('role-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('role-id').value;
    const name = document.getElementById('role-name').value;
    const permission_ids = Array.from(document.querySelectorAll('input[name="role_perm_ids"]:checked')).map(cb => Number(cb.value));

    try {
      if (id) {
        await apiFetch(`/api/roles/${id}`, { method: 'PUT', body: JSON.stringify({ name, permission_ids }) });
        showToast('Role permissions updated');
      } else {
        await apiFetch('/api/roles', { method: 'POST', body: JSON.stringify({ name, permission_ids }) });
        showToast('New role created');
      }
      closeRoleModal();
      await loadAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Notification Bell Toggle
  document.getElementById('notif-bell-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const dd = document.getElementById('notif-dropdown');
    dd.classList.toggle('hidden');
    if (!dd.classList.contains('hidden')) {
      loadNotifications();
    }
  });

  document.addEventListener('click', (e) => {
    const dd = document.getElementById('notif-dropdown');
    const btn = document.getElementById('notif-bell-btn');
    if (dd && !dd.classList.contains('hidden') && !dd.contains(e.target) && !btn.contains(e.target)) {
      dd.classList.add('hidden');
    }
  });

  // Discussion Comment & @Tag Form Submit
  document.getElementById('discussion-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = document.getElementById('disc-type').value;
    const id = Number(document.getElementById('disc-id').value);
    const content = document.getElementById('disc-content').value;
    const send_email = document.getElementById('disc-send-email').checked;

    try {
      const res = await apiFetch('/api/comments', {
        method: 'POST',
        body: JSON.stringify({
          type,
          id,
          content,
          mentioned_user_ids: [...selectedMentionUserIds],
          send_email
        })
      });
      document.getElementById('disc-content').value = '';
      selectedMentionUserIds.clear();
      renderDiscussionTagPills();
      showToast(res.message);
      await loadDiscussionComments(type, id);
      await loadAllData();
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Email Settings (SMTP) Form Submit (Admin / Super Admin Only)
  document.getElementById('email-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      smtp_host: document.getElementById('es-smtp-host').value,
      smtp_port: document.getElementById('es-smtp-port').value,
      email: document.getElementById('es-email').value,
      password: document.getElementById('es-password').value,
      smtp_encryption: document.getElementById('es-encryption').value,
      email_content_type: document.getElementById('es-content-type').value
    };
    try {
      const res = await apiFetch('/api/email-settings', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast(res.message);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // OpenWA WhatsApp Settings Form
  document.getElementById('whatsapp-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const events = {};
    document.querySelectorAll('input[name="wa_event"]').forEach(cb => {
      events[cb.value] = Boolean(cb.checked);
    });
    const payload = {
      enabled: document.getElementById('wa-enabled').checked,
      base_url: document.getElementById('wa-base-url').value.trim(),
      session_id: document.getElementById('wa-session-id').value.trim(),
      api_key: document.getElementById('wa-api-key').value.trim(),
      default_country_code: document.getElementById('wa-country-code').value.trim() || '971',
      events
    };
    try {
      const res = await apiFetch('/api/whatsapp-settings', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast(res.message);
      await loadEmailSettings();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Google Calendar API Settings Form
  document.getElementById('gcal-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      enabled: document.getElementById('gcal-enabled').checked,
      sync_meetings: document.getElementById('gcal-sync-meetings').checked,
      sync_breaks: document.getElementById('gcal-sync-breaks').checked,
      show_external_events: document.getElementById('gcal-show-external')?.checked !== false,
      remind_external_events: document.getElementById('gcal-remind-external')?.checked !== false,
      remind_external_guests: Boolean(document.getElementById('gcal-remind-external-guests')?.checked),
      client_id: document.getElementById('gcal-client-id').value.trim(),
      client_secret: document.getElementById('gcal-client-secret').value.trim(),
      calendar_id: document.getElementById('gcal-calendar-id').value.trim() || 'primary'
    };
    try {
      const res = await apiFetch('/api/google-calendar/settings', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast(res.message);
      await loadEmailSettings();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // OpenRouter AI MoM Compiler Settings Form
  document.getElementById('ai-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      enabled: document.getElementById('ai-enabled').checked,
      auto_fallback_free: document.getElementById('ai-auto-fallback').checked,
      api_key: document.getElementById('ai-api-key').value.trim(),
      base_url: document.getElementById('ai-base-url').value.trim() || 'https://openrouter.ai/api/v1/chat/completions',
      selected_model: document.getElementById('ai-model-select').value,
      custom_models: aiCustomModelsDraft
    };
    try {
      const res = await apiFetch('/api/ai-settings', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast(res.message);
      await loadEmailSettings();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Meeting Defaults Form (Office Location, Phone & Online Link)
  document.getElementById('meeting-defaults-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      default_mode: document.getElementById('md-default-mode')?.value || 'on_location',
      default_location: document.getElementById('md-default-location')?.value.trim() || '',
      default_office_phone: document.getElementById('md-default-phone')?.value.trim() || '',
      default_online_link: document.getElementById('md-default-online')?.value.trim() || '',
      extra_locations: document.getElementById('md-extra-locations')?.value || '',
      extra_phones: document.getElementById('md-extra-phones')?.value || ''
    };
    try {
      const res = await apiFetch('/api/meeting-defaults', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      if (res.meetingDefaults) state.meetingDefaults = res.meetingDefaults;
      showToast(res.message || 'Meeting defaults saved!');
      await loadEmailSettings();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Daily Checklist Item Create Form
  document.getElementById('checklist-item-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      user_id: Number(document.getElementById('cl-new-user')?.value),
      title: document.getElementById('cl-new-title')?.value.trim(),
      target_time: document.getElementById('cl-new-time')?.value || '',
      end_time: document.getElementById('cl-new-end-time').value,
      frequency: document.getElementById('cl-new-frequency').value,
      weekdays: readBreakWeekdays(document.getElementById('cl-new-weekdays')),
      start_date: document.getElementById('cl-new-start-date').value,
      is_mandatory: Boolean(document.getElementById('cl-new-mandatory')?.checked)
    };
    try {
      const editingId = checklistState.editingId;
      const res = await apiFetch(`/api/checklists/items${editingId ? `/${encodeURIComponent(editingId)}` : ''}`, {
        method: editingId ? 'PUT' : 'POST',
        body: JSON.stringify(payload)
      });
      showToast(res.message || 'Checklist item saved');
      closeChecklistItemModal();
      const sel = document.getElementById('cl-user-select');
      if (sel && payload.user_id) sel.value = String(payload.user_id);
      await loadDailyChecklists();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Email Branding & Theme Form
  document.getElementById('email-branding-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      brand_name: document.getElementById('eb-brand-name')?.value.trim() || 'Docman',
      logo_url: document.getElementById('eb-logo-url')?.value.trim() || '',
      header_bg: document.getElementById('eb-header-bg')?.value.trim() || '#282319',
      accent_color: document.getElementById('eb-accent-color')?.value.trim() || '#e4ad16',
      footer_text: document.getElementById('eb-footer-text')?.value.trim() || 'Docman • Dubai, UAE',
      website_url: document.getElementById('eb-website-url')?.value.trim() || 'https://docman.ae'
    };
    try {
      const res = await apiFetch('/api/email-branding', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast(res.message || 'Email Branding saved!');
      await loadEmailSettings();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Subtask Creation Form inside Task Detailed View
  document.getElementById('subtask-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const parentTaskId = Number(document.getElementById('disc-id').value);
    const parentTask = state.tasks.find(t => Number(t.id) === parentTaskId);
    if (!parentTask) return;

    const user_ids = Array.from(document.querySelectorAll('input[name="subtask_user_ids"]:checked')).map(cb => Number(cb.value));
    const payload = {
      title: document.getElementById('subtask-title').value,
      project_id: Number(parentTask.project_id),
      parent_id: parentTaskId,
      status_id: Number(document.getElementById('subtask-status').value),
      priority_id: Number(document.getElementById('subtask-priority').value) || null,
      due_date: document.getElementById('subtask-due-date').value || null,
      user_ids,
      send_email_notification: true
    };

    try {
      await apiFetch('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
      document.getElementById('subtask-title').value = '';
      showToast('Subtask created & assignees notified');
      await loadAllData();
      await loadTaskDetailSections(parentTaskId);
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Inline Task Creation Form inside Project Detailed View
  document.getElementById('proj-inline-task-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const projectId = Number(document.getElementById('pit-project-id').value);
    const user_ids = Array.from(document.querySelectorAll('input[name="pit_user_ids"]:checked')).map(cb => Number(cb.value));

    const payload = {
      title: document.getElementById('pit-title').value,
      project_id: projectId,
      status_id: Number(document.getElementById('pit-status').value),
      priority_id: Number(document.getElementById('pit-priority').value) || null,
      due_date: document.getElementById('pit-due-date').value || null,
      start_time: document.getElementById('pit-start-time').value || null,
      end_time: document.getElementById('pit-end-time').value || null,
      user_ids,
      send_email_notification: true
    };

    try {
      await apiFetch('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
      document.getElementById('pit-title').value = '';
      showToast('Task created inside project & team notified');
      await loadAllData();
      await openProjectDetailModal(projectId);
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Project Detailed View Comment & @Tag Form
  document.getElementById('proj-detail-comment-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const projectId = Number(document.getElementById('pit-project-id').value);
    const content = document.getElementById('detail-proj-comment-input').value;
    const send_email = document.getElementById('detail-proj-comment-email').checked;

    try {
      const res = await apiFetch('/api/comments', {
        method: 'POST',
        body: JSON.stringify({
          type: 'project',
          id: projectId,
          content,
          mentioned_user_ids: [...selectedProjDetailMentions],
          send_email
        })
      });
      document.getElementById('detail-proj-comment-input').value = '';
      selectedProjDetailMentions.clear();
      showToast(res.message);
      await loadAllData();
      await openProjectDetailModal(projectId);
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}
