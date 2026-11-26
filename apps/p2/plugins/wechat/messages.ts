// The Weixin bot in the languages p2 offers. `en` is the source catalog: the bot's settings page and the team row.

import { defineMessages } from "@p2/app/v1";

export const wechatMessages = defineMessages("p2.wechat", {
	en: {
		wechat: "Weixin",
		botName: "WeixinBot",
		connect: "Connect Weixin",
		openScanPage: "Open the scan page",
		scanHint: "Open the page on your phone and confirm the sign-in there.",
		scaned: "Scanned. Confirm on your phone.",
		enterPin: "Enter the number Weixin shows on your phone.",
		pinHint: "Pin",
		submitPin: "Submit",
		connected: "Connected",
		logout: "Sign out",
		lastMessage: "Last message",
		tokenExpired: "The Weixin login expired. Connect again.",
		loginFailed: "The Weixin login failed.",
		reconnect: "Connect again",
	},
	"zh-CN": {
		wechat: "微信",
		botName: "微信Bot",
		connect: "连接微信",
		openScanPage: "打开扫码页",
		scanHint: "在手机上打开这个页面并确认登录。",
		scaned: "已扫码，请在手机上确认。",
		enterPin: "输入手机微信上显示的数字。",
		pinHint: "数字",
		submitPin: "提交",
		connected: "已连接",
		logout: "退出登录",
		lastMessage: "最后一条消息",
		tokenExpired: "微信登录已失效，请重新连接。",
		loginFailed: "微信登录失败。",
		reconnect: "重新连接",
	},
});
