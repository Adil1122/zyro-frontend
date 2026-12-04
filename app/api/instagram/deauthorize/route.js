import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getInstagramConfig } from '@/lib/instagram/config';
import { parseSignedRequest } from '@/lib/messenger/webhook';
import { handleInstagramDeauthorize } from '@/lib/instagram/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * Instagram "Deauthorize callback URL" (Instagram → API setup with Instagram login → Business login settings).
 * Meta POSTs a signed_request when an Instagram user removes Zyro; their accounts become permission_revoked.
 */
export async function POST(request) {
    const { appSecret, metaAppSecret } = getInstagramConfig();
    let signed = null;
    try {
        signed = (await request.formData()).get('signed_request');
    } catch {
        signed = null;
    }
    const data = parseSignedRequest(signed, appSecret) || parseSignedRequest(signed, metaAppSecret);
    if (!data?.user_id) return new Response('Invalid request', { status: 400 });
    if (!supabaseAdmin) return new Response('Server not configured', { status: 500 });

    await handleInstagramDeauthorize(supabaseAdmin, data.user_id);
    return new Response('OK', { status: 200 });
}
