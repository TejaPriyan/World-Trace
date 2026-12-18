import type { Connector } from '../core/connector.ts';
import type { AisConnector } from '../connectors/vessels/aisstream.ts';
import { createAdsbFiConnector } from '../connectors/aircraft/adsbfi.ts';
import { createAdsbLolConnector } from '../connectors/aircraft/adsblol.ts';
import { createOpenSkyConnector } from '../connectors/aircraft/opensky.ts';
import { createOpenMeteoAqiConnector } from '../connectors/airquality/open-meteo-aqi.ts';
import { createSensorCommunityConnector } from '../connectors/airquality/sensor-community.ts';
import { createAustinCamerasConnector } from '../connectors/cameras/austin.ts';
import { createCaltransConnector } from '../connectors/cameras/caltrans.ts';
import { createDataGovSgConnector } from '../connectors/cameras/datagovsg.ts';
import { createDigitrafficCamerasConnector } from '../connectors/cameras/digitraffic.ts';
import { createHkTdCamerasConnector } from '../connectors/cameras/hk-td.ts';
import { createLtaConnector } from '../connectors/cameras/lta.ts';
import { createNy511Connector } from '../connectors/cameras/ny511.ts';
import { createPublicLiveStreamsConnector } from '../connectors/cameras/public-live-streams.ts';
import { createTflConnector } from '../connectors/cameras/tfl.ts';
import { createWindyConnector } from '../connectors/cameras/windy.ts';
import { createYoutubeConnector } from '../connectors/cameras/youtube.ts';
import { createKevConnector } from '../connectors/cyber/kev.ts';
import { createWorldBankConnector } from '../connectors/economy/worldbank.ts';
import { createEmscConnector } from '../connectors/hazards/emsc.ts';
import { createEonetConnector } from '../connectors/hazards/eonet.ts';
import { createFirmsConnector } from '../connectors/hazards/firms.ts';
import { createGdacsConnector } from '../connectors/hazards/gdacs.ts';
import { createNoaaSwpcConnector } from '../connectors/hazards/noaa-swpc.ts';
import { createNwsConnector } from '../connectors/hazards/nws.ts';
import { createUsgsConnector } from '../connectors/hazards/usgs.ts';
import { createWhoDonConnector } from '../connectors/health/who-don.ts';
import { createOurAirportsConnector } from '../connectors/infrastructure/ourairports.ts';
import { createGdeltConnector } from '../connectors/news/gdelt.ts';
import { createSpaceflightNewsConnector } from '../connectors/news/spaceflight-news.ts';
import { createUnNewsConnector } from '../connectors/news/un-news.ts';
import { createCelesTrakConnector } from '../connectors/space/celestrak.ts';
import { createLaunchLibraryConnector } from '../connectors/space/launch-library.ts';
import { createWhereTheIssConnector } from '../connectors/space/wheretheiss.ts';
import { createAisStreamConnector } from '../connectors/vessels/aisstream.ts';
import { createDigitrafficMarineConnector } from '../connectors/vessels/digitraffic-marine.ts';
import { createOpenMeteoConnector } from '../connectors/weather/open-meteo.ts';

export interface ConnectorSet {
  connectors: Connector[];
  /** The vessel connector holds a live WebSocket client; the app keeps a handle to report its state. */
  ais: AisConnector;
}

/** Every data source WORLDTRACE can read, grouped by layer. Sources without credentials report "not configured". */
export function createConnectors(): ConnectorSet {
  const ais = createAisStreamConnector();
  const connectors: Connector[] = [
    // Cameras
    createWindyConnector(),
    createLtaConnector(),
    createDataGovSgConnector(),
    createNy511Connector(),
    createCaltransConnector(),
    createPublicLiveStreamsConnector(),
    createDigitrafficCamerasConnector(),
    createTflConnector(),
    createHkTdCamerasConnector(),
    createAustinCamerasConnector(),
    createYoutubeConnector(),
    // Aircraft
    createAdsbLolConnector(),
    createAdsbFiConnector(),
    createOpenSkyConnector(),
    // Ships
    ais,
    createDigitrafficMarineConnector(),
    // Hazards
    createUsgsConnector(),
    createEmscConnector(),
    createEonetConnector(),
    createGdacsConnector(),
    createNwsConnector(),
    createNoaaSwpcConnector(),
    createFirmsConnector(),
    // News, health, weather, air quality
    createGdeltConnector(),
    createUnNewsConnector(),
    createSpaceflightNewsConnector(),
    createWhoDonConnector(),
    createOpenMeteoConnector(),
    createSensorCommunityConnector(),
    createOpenMeteoAqiConnector(),
    // Space
    createWhereTheIssConnector(),
    createCelesTrakConnector(),
    createLaunchLibraryConnector(),
    // Infrastructure, cyber, economy
    createOurAirportsConnector(),
    createKevConnector(),
    createWorldBankConnector(),
  ];
  return { connectors, ais };
}
