const path = require('path');
module.exports = {
  apps: [{
    name: 'billing-kalimasada',
    script: path.join(__dirname, 'app.js'),
    cwd: __dirname,
    instances: 1,
    exec_mode: 'fork',
    watch: false,
    autorestart: true,
    node_args: '--max-old-space-size=1024',
    max_memory_restart: '1536M',
    kill_timeout: 8000,
    env: {
      NODE_ENV: 'production',
      PM2_APP_NAME: 'billing-kalimasada',
      RUN_VIA_PM2: '1',
      UV_THREADPOOL_SIZE: '24',
      SKIP_BAILEYS_AUTOCONNECT: '1',
      BAILEYS_ALLOW_TENANT_IDS: 'all',
      // skynet (tenant 2): sesi kosong — izinkan QR satu tenant tanpa buka mass-QR
      BAILEYS_FORCE_QR_TENANT_IDS: '2',
      SKIP_HEAVY_MONITORS: '1',
      SKIP_DASHBOARD_MIKROTIK: '0',
      SKIP_SIDEBAR_BADGES: '0',
      SKIP_MOBILE_NOTIFICATIONS: '1',
      SKIP_ISOLIR_DNS: '0',
      SKIP_CUSTOMER_PPPOE_TRAFFIC: '0',
      SKIP_OLT_SYNC: '0',
      SKIP_PPPOE_MONITORS: '0',
      SKIP_RADIUS_MYSQL_SYNC: '1',
      RADIUS_POP_SYNC_DISABLE: '0'
    }
  }]
};
