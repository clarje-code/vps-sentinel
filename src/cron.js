import cron from 'node-cron';
import fs from 'fs';

export class CronMonitor {
  constructor(configPath, notifier) {
    this.configPath = configPath;
    this.notifier = notifier;
    this.failedRoutes = new Map(); // clé: "appId:routePath", valeur: { timestamp, error }
  }

  start() {
    const config = this.loadConfig();
    const interval = config.settings?.cron_interval || '*/15 * * * *';

    console.log(`[Cron Monitor] Tâche planifiée activée avec l'intervalle : "${interval}"`);

    cron.schedule(interval, async () => {
      console.log(`[Cron Monitor] Exécution du contrôle de santé périodique...`);
      await this.runAllChecks();
    });
  }

  loadConfig() {
    return JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
  }

  async runAllChecks() {
    const config = this.loadConfig();
    const apps = config.apps.filter(a => a.enabled !== false);

    for (const app of apps) {
      try {
        await this.checkApp(app);
      } catch (err) {
        console.error(`[Cron Monitor] Erreur lors du check de ${app.name}:`, err.message);
      }
    }
  }

  async checkApp(app) {
    const healthEndpoint = app.healthcheck?.endpoint || '/up';
    const targetUrl = `${app.base_url}${healthEndpoint}`;
    const maxLatency = app.healthcheck?.max_latency_ms || 1000;

    // 1. Contrôle du Healthcheck (/up)
    const start = Date.now();
    let healthOk = false;
    try {
      const res = await fetch(targetUrl, { signal: AbortSignal.timeout(6000) });
      const latency = Date.now() - start;

      if (res.status !== (app.healthcheck?.expected_status || 200)) {
        await this.handleRouteFailure(app, healthEndpoint, targetUrl, res.status, `Statut inattendu: ${res.status}`, latency);
      } else {
        healthOk = true;
        this.handleRouteSuccess(app, healthEndpoint, targetUrl);

        if (latency > maxLatency) {
          console.warn(`[Cron Monitor] ⚠️ ${app.name} latence élevée sur ${healthEndpoint}: ${latency}ms`);
        }
      }
    } catch (e) {
      await this.handleRouteFailure(app, healthEndpoint, targetUrl, 0, `Connexion impossible / timeout: ${e.message}`, Date.now() - start);
    }

    // Si le conteneur ne répond même pas au /up, inutile de tester le reste
    if (!healthOk) {
      return;
    }

    // 2. Contrôle proactif des routes critiques (liens, pages clés, login)
    const routes = app.critical_routes || [];
    const fatalKeywords = [
      'SQLSTATE[',
      'Fatal error:',
      'Parse error:',
      'ErrorException',
      'Call to undefined',
      'Class not found',
      'Whoops! There was an error'
    ];

    for (const route of routes) {
      const routePath = route.path;
      const fullUrl = `${app.base_url}${routePath}`;
      const expectedStatus = route.expected_status || 200;
      const rStart = Date.now();

      try {
        const res = await fetch(fullUrl, {
          headers: { 'User-Agent': 'VPS-Sentinel-SmokeCheck/1.0' },
          signal: AbortSignal.timeout(7000)
        });
        const latency = Date.now() - rStart;

        if (res.status !== expectedStatus) {
          await this.handleRouteFailure(
            app,
            routePath,
            fullUrl,
            res.status,
            `Code HTTP ${res.status} au lieu de ${expectedStatus}`,
            latency
          );
          continue;
        }

        // Vérification du contenu HTML pour détecter les pages de crash blanches ou silencieuses
        const bodyText = await res.text();
        const matchedFatal = fatalKeywords.find(kw => bodyText.includes(kw));

        if (matchedFatal) {
          await this.handleRouteFailure(
            app,
            routePath,
            fullUrl,
            res.status,
            `Erreur fatale PHP détectée dans la page : "${matchedFatal}"`,
            latency
          );
          continue;
        }

        if (route.match_string && !bodyText.includes(route.match_string)) {
          await this.handleRouteFailure(
            app,
            routePath,
            fullUrl,
            res.status,
            `Contenu attendu absent de la page (manque: "${route.match_string}")`,
            latency
          );
          continue;
        }

        // Si tout est conforme : validation / rétablissement
        this.handleRouteSuccess(app, routePath, fullUrl);

      } catch (err) {
        await this.handleRouteFailure(
          app,
          routePath,
          fullUrl,
          0,
          `Échec réseau / timeout : ${err.message}`,
          Date.now() - rStart
        );
      }
    }
  }

  async handleRouteFailure(app, routePath, url, status, error, latencyMs) {
    const key = `${app.id}:${routePath}`;
    const now = Date.now();
    const existing = this.failedRoutes.get(key);

    // Anti-flood : n'alerte immédiatement que si nouvelle panne ou si panne persistante > 1 heure
    const ONE_HOUR = 60 * 60 * 1000;
    if (!existing || (now - existing.timestamp > ONE_HOUR)) {
      this.failedRoutes.set(key, { timestamp: now, error });
      console.error(`[Cron Monitor] 🚨 Alerte route défaillante sur ${app.name} (${routePath}): ${error}`);
      await this.notifier.sendRouteAlert({
        appName: app.name,
        routePath,
        url,
        status,
        error,
        latencyMs
      });
    }
  }

  handleRouteSuccess(app, routePath, url) {
    const key = `${app.id}:${routePath}`;
    if (this.failedRoutes.has(key)) {
      this.failedRoutes.delete(key);
      console.log(`[Cron Monitor] ✅ Rétablissement constaté sur ${app.name} (${routePath})`);
      this.notifier.sendRecoveryAlert({
        appName: app.name,
        routePath,
        url
      }).catch(e => console.error('[Notifier] Erreur sendRecoveryAlert:', e.message));
    }
  }
}
