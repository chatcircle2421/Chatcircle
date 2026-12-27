// Public client configuration. Only the publishable key lives here: it is designed
// for browsers and is protected by Row Level Security. Never put a secret or
// service-role key in frontend code.
window.CHATCIRCLE_CONFIG = {
  supabaseUrl: 'https://iassgvuwwtllwkuzchze.supabase.co',
  supabasePublishableKey: 'sb_publishable_QK5YAsxrw-EnTZ9xXtZKQA_-vWv7Asz',
  phoneAuthEnabled: false,
  googleAuthEnabled: false,
  // Dev-only test sign-in. MUST stay false in any shipped build.
  devTestSignIn: false
};
