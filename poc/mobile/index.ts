// First: native crypto and the random source, before anything imports ethers.
import './src/polyfills';

import { registerRootComponent } from 'expo';

import App from './App';

registerRootComponent(App);
