import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getMessengerConfig } from '@/lib/messenger/config';
import { parseSignedRequest } from '@/lib/messenger/webhook';
import { handleDeauthorize } from '@/lib/messenger/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * Meta "Deauthorize callback URL" (App settings → Facebook Login for Business → Settings).
 * Meta POSTs a signed_request when a Facebook user removes the Zyro app; every Page that user
 * connected is marked permission_revoked so the dashboard stops showing it as Connected.
 */
export async function POST(request) {
    const { appSecret } = getMessengerConfig();
    let signed = null;
    try {
        const form = await request.formData();
        signed = form.get('signed_request');
    } catch {
        signed = null;
    }
    const data = parseSignedRequest(signed, appSecret);
    if (!data?.user_id) return new Response('Invalid request', { status: 400 });
    if (!supabaseAdmin) return new Response('Server not configured', { status: 500 });

    await handleDeauthorize(supabaseAdmin, data.user_id);
    return new Response('OK', { status: 200 });
}
