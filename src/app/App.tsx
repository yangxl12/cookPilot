import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Context, type AppContext, type Route, type Work } from './context';
import { notify, ToastHost } from './toast';
import { db, setSetting } from '../storage/db';
import {
  cancelTask,
  createTask,
  initialize,
  pageOwner,
  pruneHistory,
  readModelKey,
} from '../storage/repository';
import type { Task } from '../domain/schema';
import { Home } from '../features/home/Home';
import { Drawer } from '../features/home/Drawer';
import { useSideDrawer } from '../features/home/useSideDrawer';
import { useAppData } from './data';
import { useVisualViewport } from '../shared/useVisualViewport';
import { TimerClock } from '../features/cooking/TimerClock';
import { PageBoundary } from '../shared/PageBoundary';
import { startTaskBudget, TaskTimeoutError } from '../services/ai/budget';

const HistorySheet = lazy(() =>
  import('../features/home/Navigation').then((m) => ({ default: m.HistorySheet })),
);
const Timers = lazy(() =>
  import('../features/cooking/Timers').then((m) => ({ default: m.Timers })),
);
const Settings = lazy(() =>
  import('../features/settings/Settings').then((m) => ({ default: m.Settings })),
);
const ModelSwitch = lazy(() =>
  import('../features/settings/PreferenceSheets').then((m) => ({ default: m.ModelSwitch })),
);
const PreferencesSheet = lazy(() =>
  import('../features/settings/PreferenceSheets').then((m) => ({ default: m.PreferencesSheet })),
);

const SearchPage = lazy(() =>
  import('../features/search/SearchPage').then((m) => ({ default: m.SearchPage })),
);
const RecipePages = lazy(() =>
  import('../features/recipes/RecipePages').then((m) => ({ default: m.RecipePages })),
);
const Cooking = lazy(() =>
  import('../features/cooking/Cooking').then((m) => ({ default: m.Cooking })),
);
const DrawerMemo = memo(Drawer);

function parseRoute(): Route {
  const [page, query] = location.hash.slice(1).split('?');
  if (page === 'recipes' || page === 'library/recipes') return { page: 'recipes' };
  if (page === 'ai-recipes' || page === 'library') return { page: 'ai-recipes' };
  if (page === 'settings') return { page: 'settings' };
  if (page === 'search') return { page: 'search' };
  if (['cook', 'overview', 'finish'].includes(page))
    return {
      page: 'cook',
      sessionId:
        new URLSearchParams(query).get('session') ??
        localStorage.getItem('cookpilot-current') ??
        undefined,
    };
  return { page: 'home' };
}
export function App() {
  const [ready, setReady] = useState(false);
  const [fatal, setFatal] = useState('');
  const [route, setRoute] = useState<Route>(parseRoute);
  const [busy, setBusy] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'history' | 'models' | 'preferences' | 'timers' | null>(null);
  const drawer = useSideDrawer(sheet !== null || route.page !== 'home');
  const [composerHost, setComposerHost] = useState<HTMLDivElement | null>(null);
  const active = useRef<{ controller: AbortController; taskId?: string } | null>(null);
  const data = useAppData();
  useVisualViewport();
  const safe: AppContext['safe'] = useCallback(async (operation, success) => {
    try {
      const result = await operation();
      if (success) notify(success, 'success');
      return result;
    } catch (error) {
      notify(error instanceof Error ? error.message.slice(0, 700) : '操作失败，请重试', 'error');
      return undefined;
    }
  }, []);
  const cancel = useCallback(async () => {
    const request = active.current;
    active.current = null;
    setBusy(null);
    if (request) {
      request.controller.abort();
      if (request.taskId) await cancelTask(request.taskId);
    }
  }, []);
  const showTimers = useCallback(() => setSheet('timers'), []);
  const showModels = useCallback(() => setSheet('models'), []);
  const showPreferences = useCallback(() => setSheet('preferences'), []);
  const showHistory = useCallback(() => setSheet('history'), []);
  const navigate = useCallback(
    async (next: Route) => {
      await cancel();
      drawer.hide();
      setSheet(null);
      if (next.sessionId) {
        try {
          localStorage.setItem('cookpilot-current', next.sessionId);
        } catch {
          /* The route URL still persists the session identity. */
        }
      }
      const hash = `#${next.page}${next.sessionId ? `?session=${encodeURIComponent(next.sessionId)}` : ''}`;
      if (location.hash !== hash)
        history.pushState({ cookpilot: true, depth: (history.state?.depth ?? 0) + 1 }, '', hash);
      setRoute(next);
      window.scrollTo(0, 0);
    },
    [cancel, drawer.hide],
  );
  const back = useCallback(() => {
    if (history.state?.depth > 0) history.back();
    else void navigate({ page: 'home' });
  }, [navigate]);
  const work = useCallback<AppContext['work']>(
    async (label, kind, contextId, operation, candidate) => {
      if (active.current) return;
      const request: { controller: AbortController; taskId?: string } = {
        controller: new AbortController(),
      };
      active.current = request;
      setBusy(label);
      const stopBudget = startTaskBudget(request.controller);
      try {
        const selected = data?.models.find((m) => m.id === data.activeModelId) ?? data?.models[0];
        if (!selected) {
          setSheet(null);
          throw new Error('请先在我的厨房添加模型配置');
        }
        const key = await readModelKey(selected);
        if (active.current !== request) return;
        request.controller.signal.throwIfAborted();
        const model = { ...selected, key };
        const task: Task = await createTask(kind, contextId, selected, candidate);
        request.taskId = task.id;
        if (active.current !== request) {
          await cancelTask(task.id);
          return;
        }
        request.controller.signal.throwIfAborted();
        const context: Work = {
          task,
          model,
          signal: request.controller.signal,
          stage: (label) => {
            if (active.current === request && !request.controller.signal.aborted) setBusy(label);
          },
          valid: () => active.current === request && !request.controller.signal.aborted,
        };
        await operation(context);
        if (request.controller.signal.reason instanceof TaskTimeoutError)
          throw request.controller.signal.reason;
      } catch (error) {
        if (request.taskId)
          await db.tasks
            .where('id')
            .equals(request.taskId)
            .modify((task) => {
              if (task.status === 'pending')
                task.status =
                  request.controller.signal.aborted &&
                  !(request.controller.signal.reason instanceof TaskTimeoutError)
                    ? 'cancelled'
                    : 'failed';
            })
            .catch(() => undefined);
        if (request.controller.signal.reason instanceof TaskTimeoutError)
          notify(request.controller.signal.reason.message, 'error');
        else if (!request.controller.signal.aborted)
          notify(
            error instanceof Error ? error.message.slice(0, 700) : '请求失败，请重试',
            'error',
          );
      } finally {
        stopBudget();
        if (active.current === request) {
          active.current = null;
          setBusy(null);
        }
      }
    },
    [data],
  );
  useEffect(() => {
    const root = document.documentElement;
    let scrolled = false;
    const sync = () => {
      const next = window.scrollY > 8;
      if (next === scrolled) return;
      scrolled = next;
      root.dataset.scrolled = next ? 'true' : 'false';
    };
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    return () => {
      window.removeEventListener('scroll', sync);
      delete root.dataset.scrolled;
    };
  }, []);
  useEffect(() => {
    let alive = true;
    void initialize()
      .then(async () => {
        if (
          localStorage.getItem('cookpilot.demo.v1') &&
          !(await db.settings.get('legacyMigrated'))?.value
        )
          await (await import('../storage/migration')).migrateLegacy();
      })
      .then(() => {
        if (alive) {
          setRoute(parseRoute());
          setReady(true);
        }
      })
      .catch((error) => {
        if (alive)
          setFatal(
            `无法打开本机数据库：${error.message}。请检查浏览器是否允许存储；原数据没有被清空。`,
          );
      });
    const onRoute = () => {
      void cancel().catch(() => undefined);
      drawer.hide();
      setSheet(null);
      setRoute(parseRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener('popstate', onRoute);
    window.addEventListener('hashchange', onRoute);
    if (!history.state?.cookpilot)
      history.replaceState({ cookpilot: true, depth: 0 }, '', location.hash || '#home');
    const interval = setInterval(() => {
      void pruneHistory().catch((error) => notify(`历史清理失败：${error.message}`));
    }, 60000);
    const heartbeat = setInterval(() => {
      void setSetting(`lease:${pageOwner}`, Date.now()).catch(() => undefined);
    }, 15000);
    const onHide = () => {
      void cancel().catch(() => undefined);
      void setSetting(`lease:${pageOwner}`, 0).catch(() => undefined);
    };
    window.addEventListener('pagehide', onHide);
    const onVisible = () => {
      if (document.hidden) return;
      void setSetting(`lease:${pageOwner}`, Date.now()).catch(() => undefined);
      void pruneHistory().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    return () => {
      alive = false;
      clearInterval(interval);
      clearInterval(heartbeat);
      void cancel().catch(() => undefined);
      void db.settings.delete(`lease:${pageOwner}`).catch(() => undefined);
      window.removeEventListener('popstate', onRoute);
      window.removeEventListener('hashchange', onRoute);
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
    };
  }, [cancel, drawer.hide, notify]);
  useEffect(() => {
    if (!ready || !('serviceWorker' in navigator) || import.meta.env.DEV) return;
    // Waiting workers are deliberately not activated while the user is cooking.
    void navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, { updateViaCache: 'none' })
      .catch(() => undefined);
  }, [ready]);
  // A stable context keeps toasts, sheets and the drawer from re-rendering every page.
  const context = useMemo<AppContext | null>(
    () =>
      data
        ? {
            data,
            route,
            busy,
            composerHost,
            menuOpen: drawer.open,
            safe,
            work,
            cancel,
            navigate,
            back,
            notify,
            showTimers,
            showModels,
            showPreferences,
            showHistory,
            showMenu: drawer.show,
          }
        : null,
    [
      data,
      route,
      busy,
      composerHost,
      drawer.open,
      drawer.show,
      safe,
      work,
      cancel,
      navigate,
      back,
      notify,
      showTimers,
      showModels,
      showPreferences,
      showHistory,
    ],
  );
  // Keeping the page element stable means toasts, sheets and busy labels never re-render it.
  const page = useMemo(
    () => (
      <PageBoundary key={route.page}>
        <Suspense
          fallback={
            <div className="boot" role="status">
              <LoaderCircle className="spin" size={24} />
              正在打开…
            </div>
          }
        >
          {route.page === 'home' && <Home />}
          {route.page === 'recipes' && <RecipePages key="catalog" />}
          {route.page === 'ai-recipes' && <RecipePages key="ai" ai />}
          {route.page === 'settings' && <Settings />}
          {route.page === 'search' && <SearchPage />}
          {route.page === 'cook' && <Cooking key={route.sessionId} />}
        </Suspense>
      </PageBoundary>
    ),
    [route.page, route.sessionId],
  );
  if (fatal)
    return (
      <div className="app">
        <div className="empty-state">
          <p role="alert">{fatal}</p>
          <button className="primary" onClick={() => location.reload()}>
            重试
          </button>
        </div>
      </div>
    );
  if (!ready || !data || !context)
    return (
      <div className="app">
        <div className="boot" role="status">
          <LoaderCircle className="spin" size={24} />
          正在打开厨房…
        </div>
      </div>
    );
  return (
    <Context.Provider value={context}>
      <div
        className="app"
        data-drawer={drawer.open ? 'open' : drawer.closing ? 'closing' : 'closed'}
        ref={drawer.appRef}
      >
        <DrawerMemo
          open={drawer.open}
          hidden={sheet !== null}
          onClose={drawer.hide}
          ref={drawer.drawerRef}
        />
        <div className="app-surface" inert={drawer.open}>
          <div id="app-content">{page}</div>
        </div>
        <div
          className="composer-host"
          id="composer-host"
          ref={setComposerHost}
          inert={drawer.open}
        />
        <TimerClock />
        {drawer.open && (
          <button
            className="drawer-scrim"
            aria-label="收起菜单"
            tabIndex={-1}
            onClick={drawer.hide}
          />
        )}
        <Suspense
          fallback={
            <div className="boot" role="status">
              正在打开…
            </div>
          }
        >
          {sheet === 'history' && <HistorySheet onClose={() => setSheet(null)} />}{' '}
          {sheet === 'models' && <ModelSwitch onClose={() => setSheet(null)} />}{' '}
          {sheet === 'preferences' && <PreferencesSheet onClose={() => setSheet(null)} />}{' '}
          {sheet === 'timers' && <Timers onClose={() => setSheet(null)} />}
        </Suspense>
        <ToastHost />
      </div>
    </Context.Provider>
  );
}
