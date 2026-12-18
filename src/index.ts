/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Bind resources to your worker in `wrangler.jsonc`. After adding bindings, a type definition for the
 * `Env` object can be regenerated with `npm run cf-typegen`.
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

import { Keypair, VersionedTransaction, TransactionMessage } from "@solana/web3.js"
import { tokenDecimalHashMap,
	tokenMintAddressHashMap,
	tokenNamesHashMap,
	tokenSellAmountsHashMap } from "./Tokens"
import BN from "bn.js"
import { getAnchorWorkSpace, validateIncomingTransactions, confirmTransactionPolling, parseProgramErrorCode } from "./AnchorWorkSpace"
import { MAINTENANCE_MODE,
	USE_JITO_BUNDLES } from "./EnvironmentSettings"
import { sleep } from "./Helper"
import { checkStableCoinsAndSetUSDC } from "./StableCoinPegChecker"
import { getMultiSourcePrices } from "./PriceChecker"
//import { searcher, bundle } from "jito-ts"

export function buildOraclePricePayload(
	data: Array<{ tokenId: number; normalizedPrice18Decimals: BN }>,
	slot: BN,
): { data: Array<{ tokenId: number; normalizedPrice18Decimals: BN }>; slot: BN }
{
	return { data, slot }
}

export default
{
	async fetch(request, env, ctx): Promise<Response>
	{
		//Enable CORS
		if(request.method === 'OPTIONS')
		{
			return new Response(null,
      {
        headers:
        {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          //Explicitly accept any headers requested by the client (such as content-type)
          'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') || 'Content-Type, Accept',
          'Access-Control-Max-Age': '86400', //Cache preflight for 24 hours to reduce latency!
        },
      })
		}

		const url = new URL(request.url)

		//Oracle update endpoint
		if(url.pathname === '/Api/bundleProtocolPriceTransactions' && request.method === 'POST')
			return bundleProtocolPriceTransactions(request, env)

		return new Response('Hello World! Brah!',
		{
			headers:
			{
				'Access-Control-Allow-Origin': '*',
			},
		})
	}
} satisfies ExportedHandler<Env>

async function bundleProtocolPriceTransactions(request: Request, env: any): Promise<Response>
{
	console.log("Received request for bundleProtocolPriceTransactions: \n", request, '\n')

	const program = getAnchorWorkSpace(env)

	if(MAINTENANCE_MODE)
		return new Response(
			JSON.stringify(
			{
				error: 'Price Oracle API is currently unavailable for maintenance'
			}),
			{
				status: 500,
				headers:
				{
					'Content-Type': 'application/json',
					'Access-Control-Allow-Origin': '*',
				},
			}
		)

	try
	{
		//Grab the raw binary array directly from the request strea
    const [tokenIds, hydratedTransactions] = await getTokenIdsAndSignedTransactionsFromMessageBuffer(request)

		const transactionSignerPubKey = validateIncomingTransactions(hydratedTransactions, program)
		console.log("transactionSignerPubKey: ", transactionSignerPubKey.toBase58() + '\n')
		
		//Get USDC Value first
		const usdcTrueValue = await checkStableCoinsAndSetUSDC(env)
		//Pad string out to 19 characters to guarantee the slice logic functions cleanly below $1.00
		const priceStringClean = usdcTrueValue.toString().padStart(19, '0')
		const integerPart = priceStringClean.toString().slice(0, -18)
		const formatedIntegerPart = Number(integerPart).toLocaleString('en-US')
		const decimalPart = priceStringClean.toString().slice(-18)
		console.log(`Current Calculated USDC Value: $${formatedIntegerPart}.${decimalPart}` + '\n')

		//Query Jupiter V6 Routing Quotes for all other token values compared to USDC
		//const data1 = await getUSDCPrices(tokenIds, usdcTrueValue, env)
		//console.log("data1: ", data1)

		//Get median data from Jupiter, Raydium, and Carbium
		const data2 = await getMultiSourcePrices(tokenIds, usdcTrueValue, env)
		//console.log("data2: ", data2)

		/*Using api endpoint below instead of sdk since this wasn't working when deployed to cloud flare's server
		var searcherClient

		if(!USE_JITO_BUNDLES)
		{
			//Create the searcher client that will interact with Jito
			searcherClient = searcher.searcherClient("ny.testnet.block-engine.jito.wtf")
			//Subscribe to the bundle result
			searcherClient.onBundleResult(
				(result) => {
				console.log("received bundle result:", result)
			},
			(e) => {
				throw e
			}
		)*/

		var response: any
		const secretKeyArray = JSON.parse(env.ORACLE_SECRET_KEY)
  	const oracleKeypair = Keypair.fromSecretKey(new Uint8Array(secretKeyArray))

		const slot = new BN(await program.provider.connection.getSlot("processed"))

		const payload = buildOraclePricePayload(data2, slot)

		const createTempOraclePriceDataInstruction = await program.methods.createTempOraclePriceData(payload)
      .accounts({ lendingUserAddress: transactionSignerPubKey })
			.instruction()

    const latestBlockhash = await program.provider.connection.getLatestBlockhash()

		const messageV0 = new TransactionMessage(
		{
			payerKey: oracleKeypair.publicKey,
			recentBlockhash: latestBlockhash.blockhash,
			instructions: [createTempOraclePriceDataInstruction]
		}).compileToV0Message()

		const priceTransaction = new VersionedTransaction(messageV0)

		priceTransaction.sign([oracleKeypair])

		console.log("\nprice transaction size: ", priceTransaction.serialize().length)

		if(USE_JITO_BUNDLES && hydratedTransactions.length > 1)
		{
			//1. Group the oracle tx and user txs (Max 5 total transactions)
			const bundleTransactions = [priceTransaction, ...hydratedTransactions]

			if(bundleTransactions.length > 5)
				throw new Error(`Bundle transaction length was greater than 5: ${bundleTransactions.length}`)

			//2. Serialize and Base58 encode each transaction
			const encodedTransactions = new Array(bundleTransactions.length)
			for(let i=0; i<bundleTransactions.length; i++)
				encodedTransactions[i] = Buffer.from(bundleTransactions[i].serialize()).toString('base64')
    
			//3. Send via standard fetch to Jito's REST API
			console.log("Sending off Jito Bundle")
			const jitoResponse = await fetch('https://ny.testnet.block-engine.jito.wtf/api/v1/bundles',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "sendBundle",
					params:
					[
						encodedTransactions,
						{
							"encoding": "base64"
						}
					]
				})
			})

			const getBundleResponse: any = await jitoResponse.json()

			console.log(getBundleResponse.result as String)
			const jitoStatus = await fetch('https://ny.testnet.block-engine.jito.wtf/api/v1/bundles', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "getBundleStatuses",
					params: [[getBundleResponse.result as String]]
				})
			})

			const getBundleStatusesResponse = await jitoStatus.json()
			response = { getBundleResponse, getBundleStatusesResponse }

			console.log("Jito sendBundle Response:", response)
			console.log("Jito getBundleStatuses Response:", getBundleStatusesResponse)
		}
		else
		{
			console.log("Sending off Temp Price Transaction")
			
			const priceTX = await program.provider.connection.sendRawTransaction(priceTransaction.serialize(), { skipPreflight: true })
			
			const { lastValidBlockHeight } = await program.provider.connection.getLatestBlockhash()
			await confirmTransactionPolling(
        program.provider.connection,
        priceTX,
        lastValidBlockHeight,
        "processed"
      )
		
			var userTxs = []
			for(var i=0; i<hydratedTransactions.length; i++)
			{
				try 
				{
					console.log(`Sending off User Transaction(s) ${i+1} of ${hydratedTransactions.length}`)
					userTxs[i] = await program.provider.connection.sendRawTransaction(hydratedTransactions[i].serialize(), { skipPreflight: true })
					
					const { lastValidBlockHeight } = await program.provider.connection.getLatestBlockhash()
					await confirmTransactionPolling(
						program.provider.connection,
						userTxs[i],
						lastValidBlockHeight,
						"processed"
					)
					
					console.log(`Transaction submitted successfully. Signature: ${userTxs[i]}`)
				}
				catch(error: any)
				{
					throw(error)
				}
			}

			response = userTxs
		}
		
		console.log("✅ Oracle fetched prices successfully.")

		//Serialize for JSON response
		return new Response(
			JSON.stringify(
			{
				response
			}),
			{
				status: 200,
				headers:
				{
					'Content-Type': 'application/json',
					'Access-Control-Allow-Origin': '*',
				},
			}
		)
	}
	catch(error: any)
	{
		var errorMessage = parseProgramErrorCode(error, program)
		console.error(errorMessage)

		return new Response(
			JSON.stringify(
			{
				error: errorMessage || 'Failed to generate M4A Verified Price'
			}),
			{
				status: 500,
				headers:
				{
					'Content-Type': 'application/json',
					'Access-Control-Allow-Origin': '*',
				},
			}
		)
	}
}

async function getTokenIdsAndSignedTransactionsFromMessageBuffer(request: Request): Promise<[number[], VersionedTransaction[]]>
{
	const arrayBuffer = await request.arrayBuffer()
	const view = new DataView(arrayBuffer)
	const fullUint8Array = new Uint8Array(arrayBuffer)
	const tokenIds: number[] = []
	const hydratedTransactions: VersionedTransaction[] = []
	console.log("SERVER: Incoming request content-length header =", request.headers.get("content-length"))
	console.log("SERVER: Received arrayBuffer byteLength =", arrayBuffer.byteLength, '\n')

	let offset = 0

	//Unpack Token IDs
	const tokenIdsLength = view.getUint32(offset, true)
	offset += 4
	
	for(let i = 0; i<tokenIdsLength; i++)
	{
		tokenIds.push(view.getUint8(offset))
		offset += 1
	}

	if(tokenIds.length === 0)
		throw new Error('No Token Ids Provided To Oracle')

	//Unpack and Hydrate Transactions
	const txsLength = view.getUint32(offset, true)
	offset += 4

	for (let i = 0; i<txsLength; i++)
	{
		const txSize = view.getUint32(offset, true)
		offset += 4

		//Extract the exact slice belonging to this transaction
		const txBytes = fullUint8Array.subarray(offset, offset + txSize)
		offset += txSize

		hydratedTransactions.push(VersionedTransaction.deserialize(txBytes))
	}

	return [tokenIds, hydratedTransactions]
}

/*function performED25519Signature(
  payload: { tokenIds: Buffer, normalizedPrices18Decimals: BN[], slot: BN }, 
  oracleKeypair: Keypair): number[]
{
  
  //1. Define Borsh layout matching your Rust struct: PriceDataPayload
  const layout = borsh.struct([
    borsh.vecU8("tokenIds"),
    borsh.vec(borsh.u128(), "normalizedPrices18Decimals"),
    borsh.u64("slot"),
  ])

  //2. Dynamically allocate buffer size based on payload data lengths
  const buffer = Buffer.alloc(layout.span + payload.tokenIds.length + (payload.normalizedPrices18Decimals.length * 16) + 20)
  const length = layout.encode(payload, buffer)
  
  //3. Trim the buffer to exactly match the serialized payload size
  const messageBuffer = buffer.subarray(0, length)

  //4. Generate the Ed25519 Signature
  const signatureBytes = sign.detached(messageBuffer, oracleKeypair.secretKey)

  return Array.from(signatureBytes)
}*/

async function timeOutFunction(timeToWaitInSeconds: number)
{
	timeOutCountDown(timeToWaitInSeconds)

	const timeToWaitInMilliSeconds = timeToWaitInSeconds * 1000
	console.log("\nSleeping for: " + timeToWaitInSeconds + " seconds")
	await sleep(timeToWaitInMilliSeconds)
}

function timeOutCountDown(timeToWaitInSeconds: number)
{
	var timeLeftInSeconds = timeToWaitInSeconds
	console.log(`\n${timeLeftInSeconds} Timeout Seconds Left`)

	const countDownIntervalId = setInterval(() =>
	{
		timeLeftInSeconds -= 10
		if(timeLeftInSeconds > 0)
			console.log(`${timeLeftInSeconds} Timeout Seconds Left`)
		
		if(timeLeftInSeconds <= 0)
			clearInterval(countDownIntervalId)  
	}, 10000) 
}