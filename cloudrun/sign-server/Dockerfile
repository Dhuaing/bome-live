FROM node:18-bullseye-slim

# 安装 chrome-aws-lambda 运行所需的系统依赖
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    ca-certificates \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 安装依赖
COPY package.json ./
RUN npm install --production

# 复制应用代码
COPY server.js ./

EXPOSE 8080

CMD ["node", "server.js"]
