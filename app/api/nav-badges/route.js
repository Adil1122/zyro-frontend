import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getSessionUserId } from '@/lib/serverSession';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

// Unread Messenger conversations — only for a verified session (social_* tables are server-only)
async function messengerUnread(request) {
    const uid = getSessionUserId(request);
    if (!uid || !supabaseAdmin) return 0;
    const { count } = await supabaseAdmin
        .from('social_conversations')
        .select('id', { count: 'exact', head: true })
        .eq('merchant_id', uid)
        .gt('unread_count', 0);
    return count || 0;
}

export async function GET(request) {
    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('userId');
    if (!userId) return NextResponse.json({ orders: 0, whatsapp: 0, inventory: 0, messenger: 0 });

    try {
        const [ordersResult, waResult, stockResult, messenger] = await Promise.all([
            // Pending orders needing courier booking
            supabase
                .from('orders')
                .select('*', { count: 'exact', head: true })
                .eq('user_id', userId)
                .in('status', ['pending', 'new']),

            // Open support tickets (escalated WA conversations)
            supabase
                .from('support_tickets')
                .select('*', { count: 'exact', head: true })
                .eq('user_id', userId)
                .eq('status', 'open'),

            // Low-stock products
            supabase
                .from('products')
                .select('*', { count: 'exact', head: true })
                .eq('user_id', userId)
                .lt('stock', 5)
                .gte('stock', 0),

            messengerUnread(request).catch(() => 0),
        ]);

        return NextResponse.json({
            orders: ordersResult.count || 0,
            whatsapp: waResult.count || 0,
            inventory: stockResult.count || 0,
            messenger,
        });
    } catch {
        return NextResponse.json({ orders: 0, whatsapp: 0, inventory: 0, messenger: 0 });
    }
}
