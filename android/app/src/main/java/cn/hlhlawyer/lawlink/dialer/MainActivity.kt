package cn.hlhlawyer.lawlink.dialer

import android.os.Bundle
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(DialerPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
