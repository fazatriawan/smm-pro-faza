#!/bin/bash
# Deploy bot.js + sheets.js + publishResult.js + platformUrl.js + captionTones.js ke VPS (Mac/Linux)
set -e

KEY="$HOME/.ssh/smm_vps_deploy"
HOST="root@163.245.208.211"
REMOTE_SERVICES="/opt/telegram-bridge/src/services"
REMOTE_UTILS="/opt/telegram-bridge/src/utils"
REMOTE_CONFIG="/opt/telegram-bridge/src/config"
LOCAL_SERVICES="$(dirname "$0")/../src/services"
LOCAL_UTILS="$(dirname "$0")/../src/utils"
LOCAL_CONFIG="$(dirname "$0")/../src/config"

echo "📦 Upload bot.js..."
scp -i "$KEY" "$LOCAL_SERVICES/bot.js" "$HOST:$REMOTE_SERVICES/bot.js"

echo "📦 Upload ai.js..."
scp -i "$KEY" "$LOCAL_SERVICES/ai.js" "$HOST:$REMOTE_SERVICES/ai.js"

echo "📦 Upload sheets.js..."
scp -i "$KEY" "$LOCAL_SERVICES/sheets.js" "$HOST:$REMOTE_SERVICES/sheets.js"

echo "📦 Upload publishResult.js..."
scp -i "$KEY" "$LOCAL_SERVICES/publishResult.js" "$HOST:$REMOTE_SERVICES/publishResult.js"

echo "📦 Upload postforme.js..."
scp -i "$KEY" "$LOCAL_SERVICES/postforme.js" "$HOST:$REMOTE_SERVICES/postforme.js"

scp -i "$KEY" "$LOCAL_UTILS/tiktokDelivery.js" "$HOST:$REMOTE_UTILS/tiktokDelivery.js"
scp -i "$KEY" "$LOCAL_UTILS/postStatus.js" "$HOST:$REMOTE_UTILS/postStatus.js"
scp -i "$KEY" "$LOCAL_UTILS/publishJournal.js" "$HOST:$REMOTE_UTILS/publishJournal.js"

echo "📦 Upload tiktokDelivery.js + postStatus.js..."
scp -i "$KEY" "$LOCAL_UTILS/tiktokDelivery.js" "$HOST:$REMOTE_UTILS/tiktokDelivery.js"
scp -i "$KEY" "$LOCAL_UTILS/postStatus.js" "$HOST:$REMOTE_UTILS/postStatus.js"

echo "📦 Upload platformUrl.js..."
scp -i "$KEY" "$LOCAL_UTILS/platformUrl.js" "$HOST:$REMOTE_UTILS/platformUrl.js"

echo "📦 Upload accountDayUsage.js..."
scp -i "$KEY" "$LOCAL_UTILS/accountDayUsage.js" "$HOST:$REMOTE_UTILS/accountDayUsage.js"

echo "📦 Upload captionTones.js..."
scp -i "$KEY" "$LOCAL_CONFIG/captionTones.js" "$HOST:$REMOTE_CONFIG/captionTones.js"

scp -i "$KEY" "$LOCAL_SERVICES/../index.js" "$HOST:$REMOTE_SERVICES/../index.js"

echo "File sudah diunggah. Aktifkan versi baru per bot setelah antrean publish bot tersebut selesai."
