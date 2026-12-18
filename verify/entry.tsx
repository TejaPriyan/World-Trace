/**
 * SANDBOX VERIFICATION RIG: the browser entry. It mounts the real <AtlasApp /> the way Next.js's page does, on a plain
 * page, with the stand-ins from verify/stubs in place of the packages the sandbox could not install.
 */
import { createRoot } from 'react-dom/client';
import { AtlasApp } from '@/components/atlas-app';

const host = document.getElementById('root');
if (!host) throw new Error('no #root');
createRoot(host).render(<AtlasApp />);
