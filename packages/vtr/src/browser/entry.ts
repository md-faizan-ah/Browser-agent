import { registerBrowserContainerGrouping } from './browserContainerGrouping';
import { registerBrowserDomObserver } from './browserDomObserver';
import { runBrowserVtrRender } from './browserDomWalker';
import { registerBrowserNamingAndIcons } from './browserNamingAndIcons';
import { registerBrowserPaintGapPass } from './browserPaintGapPass';
import { registerBrowserPortalDiscovery } from './browserPortalDiscovery';
import { registerBrowserRoleResolver } from './browserRoleResolver';
import { registerBrowserTableHeaders } from './browserTableHeaders';
import { registerBrowserVisibility } from './browserVisibility';

const VTR_HELPERS_VERSION = 23;

const w = window as any;
registerBrowserDomObserver();
registerBrowserPortalDiscovery();
registerBrowserNamingAndIcons();
registerBrowserContainerGrouping();
registerBrowserVisibility();
registerBrowserTableHeaders();
registerBrowserRoleResolver();
registerBrowserPaintGapPass();
w.__aiVtrRun = runBrowserVtrRender;
w.__aiVtrReady = VTR_HELPERS_VERSION;
