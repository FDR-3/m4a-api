import BN from "bn.js"
import { MAX_DEVIATION_BPS } from "./EnvironmentSettings"
import { tokenDecimalHashMap,
	tokenMintAddressHashMap,
	tokenNamesHashMap,
	tokenSellAmountsHashMap } from "./Tokens"
import { MAX_RETRY_FETCH,
	RETRY_TIME_OUT } from "./EnvironmentSettings"
import { sleep } from "./Helper"
import { USDC_MAINNET_TOKEN_MINT_ADDRESS, ZERO_BN } from "./Tokens"

enum PriceSourceIndex
{
    Jupiter = 1,
    Raydium = 2,
    Carbium = 3
}

type priceSource =
{
    priceIndex: PriceSourceIndex,
    priceSourceName: string,
    price: BN
}

export async function getMultiSourcePrices(
  tokenIds: number[],
  usdcTrueValue: BN,
  env: any
): Promise<Array<{ tokenId: number; normalizedPrice18Decimals: BN }>>
{
  const results = []
  const priceCheckedHashMap = new Map<number, boolean>()

  for(const tokenId of tokenIds)
    {
    const tokenMintAddress = tokenMintAddressHashMap.get(tokenId)

    if(!tokenMintAddress)
      throw new Error(`Requested Token Id not found in hash map for Id: ${tokenId}`)

    if(priceCheckedHashMap.get(tokenId))
      throw new Error("Duplicate Token Ids Detected")

    priceCheckedHashMap.set(tokenId, true)

    //Handle USDC
    if(tokenMintAddress === USDC_MAINNET_TOKEN_MINT_ADDRESS)
        {
      if(usdcTrueValue.lt(ZERO_BN))
        throw new Error(`The price can't be negative: ${usdcTrueValue}`)
      
      results.push({ tokenId: tokenId, normalizedPrice18Decimals: usdcTrueValue })
      continue
    }

        console.log(`Checking source consensus for token: ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

    const sellTokenDecimals = tokenDecimalHashMap.get(tokenId)
    if(!sellTokenDecimals)
      throw new Error(`Decimal entry not found in hash map for token: ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

        const tokenSellAmount = tokenSellAmountsHashMap.get(tokenId)
        if(!tokenSellAmount)
      throw new Error(`Sell amount entry not found in hash map for token: ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

    const tokenAmountSimulatedSoldBN = new BN(tokenSellAmount * Math.pow(10, sellTokenDecimals))

    //==========================================
    //FETCH FROM DIFFERENT SOURCES CONCURRENTLY
    //==========================================
    const [jupiterPrice, raydiumPrice, carbiumPrice] = await Promise.all([
      fetchJupiterPrice(tokenMintAddress, tokenId, tokenAmountSimulatedSoldBN, usdcTrueValue, env),
            fetchRaydiumPrice(tokenMintAddress, tokenId, tokenAmountSimulatedSoldBN, usdcTrueValue, env),
            fetchCarbiumPrice(tokenMintAddress, tokenId, tokenAmountSimulatedSoldBN, usdcTrueValue, env)
            //fetchBirdeyePrice(tokenMintAddress, tokenId, env)
      //fetchPythPrice(tokenId, env)
    ])

    const prices: priceSource[] = [
      { priceIndex: PriceSourceIndex.Jupiter, priceSourceName: "Jupiter", price: jupiterPrice },
      { priceIndex: PriceSourceIndex.Raydium, priceSourceName: "Raydium", price: raydiumPrice },
      { priceIndex: PriceSourceIndex.Carbium, priceSourceName: "Carbium", price: carbiumPrice }
    ]

    //==========================================
    //STRICT DEVIATION & CONSENSUS VALIDATION
    //==========================================
    const validatedPrice = validateConsensusPrices(prices, tokenId)

    results.push({ tokenId: tokenId, normalizedPrice18Decimals: validatedPrice })

    //Format for logging
    const priceStringClean = validatedPrice.toString().padStart(19, '0')
    const integerPart = Number(priceStringClean.slice(0, -18)).toLocaleString('en-US')
    const decimalPart = priceStringClean.slice(-18)
    console.log(`✅ Consensus Price Approved: $${integerPart}.${decimalPart} for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})\n`)
  }

  return results
}

/*
* Validates that all price sources agree within the maximum 1.5% allowable deviation.
* Throws an immediate error if ANY source deviates too far from the median.
*/
function validateConsensusPrices(prices: priceSource[], tokenId: number): BN
{
  //Sort prices to easily find the median
  const sorted = [...prices].sort((a, b) => (a.price.gt(b.price) ? 1 : -1))
  const median = sorted[Math.floor(sorted.length / 2)].price

	console.log("MAX_DEVIATION_BPS: ", `(${MAX_DEVIATION_BPS / 100}%).`)

  for(let i = 0; i < prices.length; i++)
	{
    const price = prices[i].price
    const diff = price.sub(median).abs()
    
    //Calculate deviation in basis points: (diff * 10000) / median
    const deviationBps = diff.mul(new BN(10000)).div(median)
		
		console.log(`${prices[i].priceSourceName} deviationBps: `, `(${deviationBps.toNumber() / 100}%).`)
		
    if(deviationBps.gt(new BN(MAX_DEVIATION_BPS)))
      throw new Error(`🚨 ORACLE SECURITY ALERT: ${prices[i].priceSourceName} price source for token ${tokenNamesHashMap.get(tokenId)} deviates by ${(deviationBps.toNumber() / 100).toFixed(2)}% from median, exceeding safety limit (${MAX_DEVIATION_BPS / 100}%). Rejecting prices`)
  }

  //Return the median price as the safe consensus price
  return median
}

/**
* SOURCE 1: Jupiter V2/V6 Swap Quote
*/
async function fetchJupiterPrice(
  tokenMintAddress: string, 
	tokenId: number,
  tokenAmountSimulatedSoldBN: BN,
  usdcTrueValue: BN, 
  env: any
): Promise<BN>
{
	try
	{
		var response

		for(var i=1; i<=MAX_RETRY_FETCH; i++)
		{
			response = await fetch("https://api.jup.ag/swap/v2/order?" +
				new URLSearchParams({
					inputMint: tokenMintAddress,
					outputMint: USDC_MAINNET_TOKEN_MINT_ADDRESS,
					amount: tokenAmountSimulatedSoldBN.toString(),
					slippageBps: "0"
				}),
				{ headers: { "x-api-key": env.JUPITER_API_KEY } }
			)

			if(!response.ok)
			{
				const errorBody = await response.text()
				let errorMessage = errorBody
				try
				{
					const errorData: any = JSON.parse(errorBody)
					if(typeof errorData.error === "string")
						errorMessage = errorData.error
				}
				catch
				{
					//Keep the response body when it isn't JSON.
				}

				if(errorMessage.includes("429"))
				{
					console.log(`Jupiter returned 429 error: retrying in ${RETRY_TIME_OUT*i*2/1000} seconds`)
					await sleep(RETRY_TIME_OUT*i*2)//Exponential backoff, but shouldn't be too long for a stale ass price quote.
					continue
				}
				else
					throw new Error(`Source 1 (Jupiter) quote failed for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})\n${errorMessage}`)
			}

			break
		}

		if(response === undefined)
			throw new Error(`Source 1 (Jupiter) quote unavailable for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		const data: any = await response.json()
		//console.log(`\nJupiter raw data: ${JSON.stringify(data)}`)

		if(data?.outAmount === undefined || data?.outAmount === null)
			throw new Error(`Source 1 (Jupiter) quote unavailable for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)
		
		const priceImpactPct = Math.abs(parseFloat(data.priceImpactPct))
		if(!Number.isFinite(priceImpactPct))//This check prevents a NAN from passing the "if(priceImpactPct > 0.025)" check
			throw new Error(`Source 1 (Jupiter) returned invalid price impact for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)
		
		if(priceImpactPct > 0.025)
			throw new Error(`Source 1 (Jupiter) rejected: High price impact (${(priceImpactPct * 100).toFixed(2)}%)`)

		const rawOutAmount = new BN(data.outAmount)
		const usdcDecimals = new BN(1_000_000)
		const tokenDecimals = tokenDecimalHashMap.get(tokenId)
		if(tokenDecimals === undefined)
			throw new Error(`Decimal entry not found in hash map for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		const price = rawOutAmount.mul(usdcTrueValue).mul(new BN(10).pow(new BN(tokenDecimals))).div((tokenAmountSimulatedSoldBN).mul(usdcDecimals))

		//Format for logging
		const priceStringClean = price.toString().padStart(19, '0')
		const integerPart = Number(priceStringClean.slice(0, -18)).toLocaleString('en-US')
		const decimalPart = priceStringClean.slice(-18)
		console.log(`✅ Jupiter Price: $${integerPart}.${decimalPart} for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		return price
	}
	catch(err: any)
	{
		throw err
	}
}

/*
* SOURCE 2: Raydium Route API V2 Swap Quote
*/
async function fetchRaydiumPrice(
  tokenMintAddress: string,
	tokenId: number,
  tokenAmountSimulatedSoldBN: BN,
  usdcTrueValue: BN,
  env: any
): Promise<BN>
{
	try
	{
		var response 

		for(var i=1; i<=MAX_RETRY_FETCH; i++)
		{
			response = await fetch("https://transaction-v1.raydium.io/compute/swap-base-in?" +
				new URLSearchParams({
					inputMint: tokenMintAddress,
					outputMint: USDC_MAINNET_TOKEN_MINT_ADDRESS,
					amount: tokenAmountSimulatedSoldBN.toString(),
					slippageBps: "0",
					txVersion: "V0"
				})
			)

			if(!response.ok)
			{
				const errorMessage = await response.text()

				if(errorMessage.includes("429"))
				{
					console.log(`Raydium returned 429 error: retrying in ${RETRY_TIME_OUT*i*2/1000} seconds`)
					await sleep(RETRY_TIME_OUT*i*2)//Exponential backoff, but shouldn't be too long for a stale ass price quote.
					continue
				}
				else
					throw new Error(`Source 2 (Raydium) quote failed for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})\n${errorMessage}`)
			}

			break
		}

		if(response === undefined)
			throw new Error(`Source 2 (Raydium) quote unavailable for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)
		
		const data: any = await response.json()
		//console.log(`\nRaydium raw data: ${JSON.stringify(data)}`)

		if(data?.success === false)
			throw new Error(`Source 2 (Raydium) quote failed for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})\n ${data.msg}`)
		if(data?.data?.outputAmount === undefined || data?.data?.outputAmount === null)
			throw new Error(`Source 2 (Raydium) quote unavailable for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)
		
		const priceImpactPct = Math.abs(parseFloat(data.data.priceImpactPct)) / 100//Has to be divided by 100 just for Raydium
		if(!Number.isFinite(priceImpactPct))//This check prevents a NAN from passing the "if(priceImpactPct > 0.025)" check
			throw new Error(`Source 2 (Raydium) returned invalid price impact for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		if(priceImpactPct > 0.025)
			throw new Error(`Source 2 (Raydium) rejected: High price impact (${(priceImpactPct * 100).toFixed(2)}%)`)

		const rawOutAmount = new BN(data.data.outputAmount)
		const usdcDecimals = new BN(1_000_000)
		const tokenDecimals = tokenDecimalHashMap.get(tokenId)
		if(tokenDecimals === undefined)
			throw new Error(`Decimal entry not found in hash map for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		const price = rawOutAmount.mul(usdcTrueValue).mul(new BN(10).pow(new BN(tokenDecimals))).div((tokenAmountSimulatedSoldBN).mul(usdcDecimals))

		//Format for logging
		const priceStringClean = price.toString().padStart(19, '0')
		const integerPart = Number(priceStringClean.slice(0, -18)).toLocaleString('en-US')
		const decimalPart = priceStringClean.slice(-18)
		console.log(`✅ Raydium Price: $${integerPart}.${decimalPart} for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		return price
	}
	catch(err: any)
	{
		throw err
	}
}

/*
* SOURCE 3: Carbium Price API
*/
async function fetchCarbiumPrice(
  tokenMintAddress: string,
	tokenId: number,
  tokenAmountSimulatedSoldBN: BN,
  usdcTrueValue: BN,
  env: any
): Promise<BN>
{
	try
	{
		var response 

		for(var i=1; i<=MAX_RETRY_FETCH; i++)
		{
			response = await fetch("https://services.carbium.sh", {
				method: "POST",
				headers: { "x-api-key": env.CARBIUM_API_KEY },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "quote",
					params: [
						{
							src_mint: tokenMintAddress,
							dst_mint: USDC_MAINNET_TOKEN_MINT_ADDRESS,
							amount_in: tokenAmountSimulatedSoldBN.toString(),
							slippage_bps: 0
						}
					]
				})
			})

			if(!response.ok)
			{
				const errorMessage = await response.text()

				if(errorMessage.includes("429"))
				{
					console.log(`Carbium returned 429 error: retrying in ${RETRY_TIME_OUT*i*2/1000} seconds`)
					await sleep(RETRY_TIME_OUT*i*2)//Exponential backoff, but shouldn't be too long for a stale ass price quote.
					continue
				}
				else
					throw new Error(`Source 3 (Carbium) quote failed for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})\n${errorMessage}`)
			}

			break
		}

		if(response === undefined)
			throw new Error(`Source 3 (Carbium) quote unavailable for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)
		
		const data: any = await response.json()
		//console.log(`\nCarbium raw data: ${JSON.stringify(data)}`)

		if(data?.result?.destAmountOut === undefined || data?.result?.destAmountOut === null)
			throw new Error(`Source 3 (Carbium) quote unavailable for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		const rawOutAmount = new BN(data.result.destAmountOut)
		const usdcDecimals = new BN(1_000_000)
		const tokenDecimals = tokenDecimalHashMap.get(tokenId)
		if(tokenDecimals === undefined)
			throw new Error(`Decimal entry not found in hash map for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		const price = rawOutAmount.mul(usdcTrueValue).mul(new BN(10).pow(new BN(tokenDecimals))).div((tokenAmountSimulatedSoldBN).mul(usdcDecimals))

		//Format for logging
		const priceStringClean = price.toString().padStart(19, '0')
		const integerPart = Number(priceStringClean.slice(0, -18)).toLocaleString('en-US')
		const decimalPart = priceStringClean.slice(-18)
		console.log(`✅ Carbium Price: $${integerPart}.${decimalPart} for ${tokenNamesHashMap.get(tokenId)} (${tokenMintAddress})`)

		return price
	}
	catch(err: any)
	{
		throw err
	}
}